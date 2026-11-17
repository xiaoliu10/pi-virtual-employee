#!/usr/bin/env python3
"""Conservative, non-executing fixed-sleep optimization for synchronous Playwright.

Only module-suite statements with statically derived Playwright receivers qualify.
Verification proves the constrained edit, not general business equivalence.
"""

from __future__ import annotations

import ast
import io
import json
import math
import sys
import tokenize
from collections import Counter
from typing import Any

MAX_SOURCE_BYTES = 256 * 1024
MAX_INPUT_BYTES = 4 * 1024 * 1024
MAX_OUTPUT_BYTES = 4 * 1024 * 1024
MAX_FINDINGS = 512
KIND = "redundant_sleep_before_explicit_wait"
REASON = "explicit_readiness_guard_with_bounded_timeout"


class InputError(Exception):
    """A safe machine-readable input failure."""


def parse(source: Any) -> ast.Module:
    """Parse bounded source without importing, evaluating, or executing it."""
    if not isinstance(source, str):
        raise InputError("source_must_be_string")
    if len(source.encode("utf-8")) > MAX_SOURCE_BYTES:
        raise InputError("source_too_large")
    try:
        return ast.parse(source)
    except (SyntaxError, ValueError, RecursionError):
        raise InputError("source_parse_error") from None


def positive_literal(node: ast.AST | None, maximum: float | None = None) -> bool:
    """Accept finite positive numeric literals, excluding booleans and expressions."""
    if not isinstance(node, ast.Constant) or type(node.value) not in (int, float):
        return False
    value = node.value
    return value > 0 and (not isinstance(value, float) or math.isfinite(value)) and (
        maximum is None or value <= maximum
    )


def root_name(node: ast.AST) -> str | None:
    """Find the name underlying a mutation target."""
    while isinstance(node, (ast.Attribute, ast.Subscript)):
        node = node.value
    return node.id if isinstance(node, ast.Name) else None


def bindings(tree: ast.Module) -> tuple[Counter[str], set[str]]:
    """Count all bindings, including nested shadows, and reject explicit mutation."""
    counts: Counter[str] = Counter()
    mutated: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            counts[node.id] += 1
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                counts[alias.asname or alias.name.split(".")[0]] += 1
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            counts[node.name] += 1
        elif isinstance(node, ast.arg):
            counts[node.arg] += 1
        elif isinstance(node, ast.ExceptHandler) and node.name:
            counts[node.name] += 1
        elif isinstance(node, (ast.MatchAs, ast.MatchStar)) and node.name:
            counts[node.name] += 1
        elif isinstance(node, ast.MatchMapping) and node.rest:
            counts[node.rest] += 1
        if isinstance(node, (ast.Attribute, ast.Subscript)) and isinstance(
            node.ctx, (ast.Store, ast.Del)
        ):
            name = root_name(node)
            if name:
                mutated.add(name)
    return counts, mutated


def provenance(node: ast.AST, env: dict[str, str]) -> str | None:
    """Recognize a deliberately small synchronous Playwright construction chain."""
    if isinstance(node, ast.Name):
        return env.get(node.id)
    if not isinstance(node, ast.Call) or any(k.arg is None for k in node.keywords):
        return None
    if isinstance(node.func, ast.Name) and env.get(node.func.id) == "sync_factory":
        return "manager" if not node.args and not node.keywords else None
    if not isinstance(node.func, ast.Attribute):
        return None
    parent = provenance(node.func.value, env)
    method = node.func.attr
    if parent == "manager" and method == "start" and not node.args and not node.keywords:
        return "playwright"
    if isinstance(node.func.value, ast.Attribute):
        device = node.func.value
        if (
            provenance(device.value, env) == "playwright"
            and device.attr in {"chromium", "firefox", "webkit"}
            and method == "launch"
        ):
            return "browser"
    if parent == "browser" and method == "new_context":
        return "context"
    if parent in {"browser", "context"} and method == "new_page":
        return "page"
    if parent == "page" and method == "locator" and len(node.args) == 1:
        if isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
            return "locator" if not node.keywords else None
    return None


def guard(node: ast.stmt, env: dict[str, str]) -> bool:
    """Require a known readiness API with explicit positive literal timeout."""
    if not isinstance(node, ast.Expr) or not isinstance(node.value, ast.Call):
        return False
    call = node.value
    if not isinstance(call.func, ast.Attribute):
        return False
    keywords = {k.arg: k.value for k in call.keywords}
    if len(keywords) != len(call.keywords) or None in keywords:
        return False
    if not positive_literal(keywords.get("timeout")):
        return False
    # Guard arguments must not invoke user code between the removed sleep and wait.
    if any(not isinstance(v, ast.Constant) for v in [*call.args, *keywords.values()]):
        return False
    receiver = provenance(call.func.value, env)
    if receiver == "page" and call.func.attr == "wait_for_selector":
        return (
            len(call.args) == 1
            and isinstance(call.args[0].value, str)
            and set(keywords) <= {"timeout", "state", "strict"}
            and ("state" not in keywords or keywords["state"].value in ("attached", "visible", "hidden", "detached"))
            and ("strict" not in keywords or type(keywords["strict"].value) is bool)
        )
    if receiver == "locator" and call.func.attr == "wait_for":
        return (
            not call.args
            and set(keywords) <= {"timeout", "state"}
            and ("state" not in keywords or keywords["state"].value in ("attached", "visible", "hidden", "detached"))
        )
    expect = call.func.value
    return (
        call.func.attr == "to_be_visible"
        and not call.args
        and set(keywords) == {"timeout"}
        and isinstance(expect, ast.Call)
        and isinstance(expect.func, ast.Name)
        and env.get(expect.func.id) == "expect"
        and len(expect.args) == 1
        and not expect.keywords
        and provenance(expect.args[0], env) == "locator"
    )


def blank_statement(source: str, node: ast.stmt) -> dict[int, str] | None:
    """Return exact replacement lines, preserving newlines and trailing comments."""
    lines = source.splitlines(keepends=True)
    start, end = node.lineno - 1, (node.end_lineno or node.lineno) - 1
    # AST columns are UTF-8 byte offsets. Work in bytes to preserve all other bytes.
    first = lines[start].encode("utf-8")
    last = lines[end].encode("utf-8")
    prefix = first[: node.col_offset]
    suffix = last[node.end_col_offset :]
    if prefix.strip() or (suffix.strip() and not suffix.lstrip().startswith(b"#")):
        return None  # Semicolon siblings must never disappear.
    # Embedded comments are retained by skipping this rare multiline shape.
    segment = "".join(lines[start : end + 1])
    for token in tokenize.generate_tokens(io.StringIO(segment).readline):
        if token.type == tokenize.COMMENT and token.start[0] < end - start + 1:
            return None
    replacements: dict[int, str] = {}
    for index in range(start, end + 1):
        line = lines[index]
        newline = "\r\n" if line.endswith("\r\n") else "\n" if line.endswith("\n") else "\r" if line.endswith("\r") else ""
        replacements[index] = newline
    replacements[start] = prefix.decode("utf-8") + replacements[start]
    replacements[end] = (prefix.decode("utf-8") if start == end else "") + suffix.decode("utf-8")
    return replacements


def eligible(source: str, tree: ast.Module) -> list[tuple[ast.Expr, dict[int, str]]]:
    """Inspect only the module suite; reject shadows and dynamic namespace writes."""
    counts, mutated = bindings(tree)
    # Aliased object mutations are deliberately unsupported throughout the file.
    if mutated:
        return []
    # Namespace metaprogramming prevents trustworthy static provenance.
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and any(a.name == "*" for a in node.names):
            return []
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in {
            "exec", "eval", "globals", "locals", "vars", "setattr", "delattr", "__import__"
        }:
            return []
    env: dict[str, str] = {}
    result: list[tuple[ast.Expr, dict[int, str]]] = []
    for index, node in enumerate(tree.body):
        additions: dict[str, str] = {}
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "time":
                    additions[alias.asname or "time"] = "time"
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                role = None
                if node.level == 0 and node.module == "time" and alias.name == "sleep":
                    role = "sleep"
                if node.level == 0 and node.module == "playwright.sync_api":
                    role = {"sync_playwright": "sync_factory", "expect": "expect"}.get(alias.name)
                if role:
                    additions[alias.asname or alias.name] = role
        elif isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            role = provenance(node.value, env)
            if role:
                additions[node.targets[0].id] = role
        for name, role in additions.items():
            if counts[name] == 1 and name not in mutated:
                env[name] = role
        if not isinstance(node, ast.Expr) or not isinstance(node.value, ast.Call):
            continue
        call = node.value
        is_sleep = isinstance(call.func, ast.Name) and env.get(call.func.id) == "sleep"
        if isinstance(call.func, ast.Attribute):
            is_sleep = call.func.attr == "sleep" and provenance(call.func.value, env) == "time"
        if not is_sleep or len(call.args) != 1 or call.keywords or not positive_literal(call.args[0], 30):
            continue
        if index + 1 >= len(tree.body) or not guard(tree.body[index + 1], env):
            continue
        if node.end_lineno == tree.body[index + 1].lineno:
            continue
        replacements = blank_statement(source, node)
        if replacements is not None:
            result.append((node, replacements))
        if len(result) >= MAX_FINDINGS:
            break
    return result


def analyze(source: Any) -> dict[str, Any]:
    """Build a candidate by removing only eligible statement text."""
    tree = parse(source)
    matches = eligible(source, tree)
    findings = [
        {"line": node.lineno, "kind": KIND, "seconds": node.value.args[0].value, "reason": REASON}
        for node, _ in matches
    ]
    if not matches:
        return {"version": 1, "findings": [], "reason": "no_eligible_sleep"}
    lines = source.splitlines(keepends=True)
    for _, replacements in matches:
        for index, replacement in replacements.items():
            lines[index] = replacement
    return {
        "version": 1,
        "findings": findings,
        "candidate": {
            "source": "".join(lines),
            "changes": [{"line": f["line"], "kind": KIND, "reason": REASON} for f in findings],
        },
    }


def verify(baseline: Any, candidate: Any) -> dict[str, Any]:
    """Independently reparse both inputs and prove exact permitted line removals."""
    before = parse(baseline)
    after = parse(candidate)
    checks = ["baseline_parses", "candidate_parses"]

    def fail(reason: str) -> dict[str, Any]:
        return {"ok": False, "reason": reason, "checks": checks + [reason]}

    original_lines = baseline.splitlines(keepends=True)
    candidate_lines = candidate.splitlines(keepends=True)
    if len(original_lines) != len(candidate_lines):
        return fail("line_count_changed")
    changed = {i for i, (a, b) in enumerate(zip(original_lines, candidate_lines)) if a != b}
    if not changed:
        return fail("no_allowed_removal")
    removed: set[int] = set()
    allowed: set[int] = set()
    for node, replacements in eligible(baseline, before):
        if not changed.intersection(replacements):
            continue
        if any(candidate_lines[i] != text for i, text in replacements.items()):
            return fail("invalid_sleep_replacement")
        allowed.update(replacements)
        removed.add(node.lineno)
    if not changed <= allowed:
        return fail("unrelated_edit")
    checks += ["only_eligible_sleep_lines_changed", "all_other_bytes_identical"]
    # Compare independently parsed ASTs after removing permitted baseline nodes.
    before.body = [node for node in before.body if node.lineno not in removed]
    if ast.dump(before, include_attributes=False) != ast.dump(after, include_attributes=False):
        return fail("guard_or_other_statement_changed")
    checks += ["guard_preserved", "remaining_ast_identical", "constrained_transform_only"]
    return {"ok": True, "reason": "verified_allowed_sleep_removal", "checks": checks}


def main() -> int:
    """Run the bounded UTF-8 JSON protocol, with source-free error messages."""
    mode = sys.argv[1] if len(sys.argv) == 2 else ""
    try:
        if mode not in {"analyze", "verify"}:
            raise InputError("invalid_subcommand")
        raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
        if len(raw) > MAX_INPUT_BYTES:
            raise InputError("input_too_large")
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeError, ValueError, RecursionError):
            raise InputError("invalid_json") from None
        if not isinstance(payload, dict):
            raise InputError("input_must_be_object")
        result = analyze(payload.get("source")) if mode == "analyze" else verify(payload.get("baseline"), payload.get("candidate"))
        code = 0
    except (InputError, UnicodeError, RecursionError, MemoryError, tokenize.TokenError) as error:
        reason = str(error) if isinstance(error, InputError) else "input_processing_error"
        result = {"ok": False, "reason": reason, "checks": [reason]} if mode == "verify" else {"version": 1, "findings": [], "reason": reason}
        code = 1
    except Exception:
        # Never emit tracebacks or source-bearing exception messages.
        result = {"ok": False, "reason": "internal_error", "checks": ["internal_error"]} if mode == "verify" else {"version": 1, "findings": [], "reason": "internal_error"}
        code = 1
    output = json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf-8")
    if len(output) > MAX_OUTPUT_BYTES:
        output = b'{"ok":false,"reason":"output_too_large","checks":["output_too_large"]}'
        code = 1
    sys.stdout.buffer.write(output + b"\n")
    return code


if __name__ == "__main__":
    raise SystemExit(main())
