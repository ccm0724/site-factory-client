#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Small strict YAML subset parser used by the dependency-free pipeline.

It intentionally supports mappings, block lists, scalar lists, quoted strings,
numbers, booleans, null values and inline string arrays. Anything else fails
loudly instead of being skipped.
"""
from pathlib import Path
import re


KEY_RE = re.compile(r"^(\s*)([A-Za-z_][\w\-.:\u4e00-\u9fff/]*):(?:\s+(.*))?$")


def _parse_scalar(raw):
    value = (raw or "").strip()
    if value == "":
        return None
    if value in ("null", "Null", "~"):
        return None
    if value in ("true", "True"):
        return True
    if value in ("false", "False"):
        return False
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        return value[1:-1]
    if value.startswith("[") and value.endswith("]"):
        inner = value[1:-1].strip()
        if not inner:
            return []
        return [_parse_scalar(part) for part in _split_inline(inner)]
    if re.fullmatch(r"-?\d+", value):
        return int(value)
    if re.fullmatch(r"-?(?:\d+\.\d*|\d*\.\d+)", value):
        return float(value)
    return value


def _split_inline(value):
    parts, quote, current = [], None, []
    for char in value:
        if quote:
            current.append(char)
            if char == quote:
                quote = None
        elif char in "\"'":
            quote = char
            current.append(char)
        elif char == ",":
            parts.append("".join(current).strip())
            current = []
        else:
            current.append(char)
    parts.append("".join(current).strip())
    return parts


def _strip_comment(line):
    output, quote = [], None
    for char in line:
        if quote:
            output.append(char)
            if char == quote:
                quote = None
        elif char in "\"'":
            quote = char
            output.append(char)
        elif char == "#":
            break
        else:
            output.append(char)
    return "".join(output).rstrip()


def _parse_block(lines, index, indent):
    while index < len(lines):
        stripped = _strip_comment(lines[index]).strip()
        if stripped:
            break
        index += 1
    if index >= len(lines):
        return {}, index
    current_indent = _indent(lines[index])
    if lines[index].lstrip().startswith("- "):
        return _parse_list(lines, index, current_indent)
    return _parse_dict(lines, index, current_indent)


def _indent(line):
    return len(line) - len(line.lstrip())


def _parse_dict(lines, index, indent):
    result = {}
    while index < len(lines):
        raw = _strip_comment(lines[index])
        if not raw.strip():
            index += 1
            continue
        current_indent = _indent(raw)
        if current_indent < indent:
            break
        if current_indent > indent:
            raise ValueError(f"unexpected indent at line {index + 1}: {raw.strip()}")
        if raw.lstrip().startswith("- "):
            break
        match = KEY_RE.match(raw)
        if not match:
            raise ValueError(f"unsupported mapping syntax at line {index + 1}: {raw.strip()}")
        key, value = match.group(2), match.group(3)
        if key in result:
            raise ValueError(f"duplicate key at line {index + 1}: {key}")
        if value is not None and value.strip():
            result[key] = _parse_scalar(value)
            index += 1
            continue
        child_index = index + 1
        while child_index < len(lines) and not _strip_comment(lines[child_index]).strip():
            child_index += 1
        if child_index >= len(lines):
            result[key] = None
            index = child_index
            continue
        child_indent = _indent(lines[child_index])
        if child_indent > indent:
            child, next_index = _parse_block(lines, child_index, child_indent)
            result[key] = child
            index = next_index
        else:
            result[key] = None
            index = child_index
    return result, index


def _parse_list(lines, index, indent):
    result = []
    while index < len(lines):
        raw = _strip_comment(lines[index])
        if not raw.strip():
            index += 1
            continue
        current_indent = _indent(raw)
        if current_indent < indent or not raw.lstrip().startswith("- "):
            break
        if current_indent != indent:
            raise ValueError(f"unexpected list indent at line {index + 1}: {raw.strip()}")
        rest = raw.lstrip()[2:].strip()
        if not rest:
            child_index = index + 1
            while child_index < len(lines) and not _strip_comment(lines[child_index]).strip():
                child_index += 1
            if child_index < len(lines) and _indent(lines[child_index]) > indent:
                child, index = _parse_block(lines, child_index, _indent(lines[child_index]))
                result.append(child)
            else:
                result.append(None)
                index = child_index
            continue
        if KEY_RE.match(" " * (current_indent + 2) + rest):
            fake_lines = [" " * (current_indent + 2) + rest] + lines[index + 1:]
            child, consumed = _parse_dict(fake_lines, 0, current_indent + 2)
            result.append(child)
            index += consumed
        else:
            result.append(_parse_scalar(rest))
            index += 1
    return result, index


def load_yaml(path):
    lines = Path(path).read_text(encoding="utf-8").splitlines()
    if lines and lines[0].strip() == "---":
        lines = lines[1:]
    if lines and lines[-1].strip() == "...":
        lines = lines[:-1]
    value, index = _parse_block(lines, 0, 0)
    while index < len(lines):
        if _strip_comment(lines[index]).strip():
            raise ValueError(f"unsupported document content at line {index + 1}")
        index += 1
    return value


if __name__ == "__main__":
    import json
    import sys
    print(json.dumps(load_yaml(sys.argv[1]), ensure_ascii=False, indent=2))
