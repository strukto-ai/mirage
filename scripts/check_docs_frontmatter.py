# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import html
import re
import sys
from pathlib import Path
from typing import Any

import yaml

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / "docs"
SNIPPETS = DOCS / "snippets"
FENCE = "---"
ACCORDION = re.compile(
    r'<Accordion\s+title="([^"]+)"[^>]*>(.*?)</Accordion>', re.S
)
TAG = re.compile(r"<[^>]+>")


def plain(text: str) -> str:
    """Text with HTML tags removed, entities decoded and whitespace collapsed.

    Args:
        text (str): Markup from a page or a structured-data answer.

    Returns:
        str: The words a reader sees, single-spaced.
    """
    return " ".join(html.unescape(TAG.sub("", text)).split())


def faq_pages(data: Any) -> list[dict[str, Any]]:
    """The FAQPage entities in a page's ``structuredData``.

    Args:
        data (Any): The ``structuredData`` value: one entity, a list of
            entities or a document with an ``@graph``.

    Returns:
        list[dict[str, Any]]: Every entity whose ``@type`` is FAQPage.
    """
    if isinstance(data, dict):
        data = data.get("@graph", [data])
    if not isinstance(data, list):
        return []
    return [
        e for e in data if isinstance(e, dict) and e.get("@type") == "FAQPage"
    ]


def faq_drift(faq: dict[str, Any], page: str) -> str | None:
    """Compare a FAQPage's questions with the page's Accordions.

    Args:
        faq (dict[str, Any]): A FAQPage entity from ``structuredData``.
        page (str): The page's text after the frontmatter.

    Returns:
        str | None: Why the FAQPage is malformed or differs from the
        Accordions, or None when both hold the same questions and answers.
    """
    questions = faq.get("mainEntity")
    if isinstance(questions, dict):
        questions = [questions]
    if not isinstance(questions, list) or not questions:
        return "structuredData FAQPage has no mainEntity questions"
    listed: dict[str, str] = {}
    for question in questions:
        question = question if isinstance(question, dict) else {}
        answer = question.get("acceptedAnswer")
        answer = answer if isinstance(answer, dict) else {}
        name, text = question.get("name"), answer.get("text")
        typed = (
            question.get("@type") == "Question"
            and answer.get("@type") == "Answer"
        )
        if not typed or not isinstance(name, str) or not isinstance(text, str):
            return (
                "structuredData FAQ entry needs @type Question with a name and "
                "an acceptedAnswer of @type Answer with text"
            )
        if name in listed:
            return f"structuredData FAQ repeats a question: {name}"
        listed[name] = plain(text)
    found = ACCORDION.findall(page)
    shown = {title: plain(body) for title, body in found}
    if len(shown) != len(found):
        return "page repeats an Accordion title, so its FAQ cannot be compared"
    for name in sorted(listed.keys() | shown.keys()):
        if listed.get(name) != shown.get(name):
            return f"structuredData FAQ differs from the page's Accordions: {name}"
    return None


def frontmatter(text: str) -> str | None:
    """The raw YAML between the opening and closing ``---`` fences.

    Args:
        text (str): Full contents of an ``.mdx`` page.

    Returns:
        str | None: The fence body, or None when the page opens with no
        fence or never closes the one it opened.
    """
    if not text.startswith(f"{FENCE}\n"):
        return None
    end = text.find(f"\n{FENCE}", len(FENCE))
    if end == -1:
        return None
    return text[len(FENCE) + 1 : end]


def check(path: Path) -> str | None:
    """Parse one page's frontmatter the way the docs builder does.

    Args:
        path (Path): Absolute path to an ``.mdx`` page.

    Returns:
        str | None: A one-line reason the page would fail the build or
        its FAQ structured data differs from the page, or None.
    """
    text = path.read_text()
    body = frontmatter(text)
    if body is None:
        return "no frontmatter block"
    try:
        parsed = yaml.safe_load(body)
    except yaml.YAMLError as exc:
        # An unquoted value holding ": " is the one that keeps recurring:
        # YAML reads it as a nested mapping key and the build stops.
        return str(exc).split("\n")[0].strip()
    if not isinstance(parsed, dict):
        return f"frontmatter is {type(parsed).__name__}, expected a mapping"
    page = text[len(FENCE) + len(body) + 2 :]
    for faq in faq_pages(parsed.get("structuredData")):
        if (reason := faq_drift(faq, page)) is not None:
            return reason
    return None


def main() -> int:
    pages = sorted(
        p for p in DOCS.rglob("*.mdx") if not p.is_relative_to(SNIPPETS)
    )
    if not pages:
        print(f"docs frontmatter check FAILED\n\nno .mdx pages under {DOCS}")
        return 1

    failures = [(p, reason) for p in pages if (reason := check(p)) is not None]
    if failures:
        print("docs frontmatter check FAILED\n")
        for path, reason in failures:
            print(f"{path.relative_to(ROOT)}: {reason}")
        print(f"\n{len(failures)} page(s) the docs build cannot parse")
        return 1

    print(f"docs frontmatter OK: {len(pages)} pages parse")
    return 0


if __name__ == "__main__":
    sys.exit(main())
