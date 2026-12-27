from http import HTTPStatus
from xml.etree import ElementTree

from mirage.core.nextcloud.search.constants import PREFIXES
from mirage.core.nextcloud.search.types import Namespace, XmlElement

for namespace, prefix in PREFIXES.items():
    ElementTree.register_namespace(prefix, namespace)


def qname(namespace: Namespace, name: str) -> str:
    return f"{{{namespace}}}{name}"


def dav(name: str) -> str:
    return qname(Namespace.DAV, name)


def parse_xml(content: bytes, *, search: bool = False) -> XmlElement:
    root = ElementTree.fromstring(content)
    if search and root.tag != dav("multistatus"):
        raise ValueError("invalid Nextcloud Files Search response")
    return root


def successful_properties(root: XmlElement) -> list[XmlElement]:
    """Property groups answered with HTTP 200, in document order.

    Args:
        root (XmlElement): one DAV response or a full multistatus.
    """
    properties: list[XmlElement] = []
    groups = (
        root.findall(dav("propstat"))
        if root.tag == dav("response")
        else root.iter(dav("propstat"))
    )
    for group in groups:
        parts = group.findtext(dav("status"), "").split()
        if len(parts) < 2 or parts[1] != str(HTTPStatus.OK.value):
            continue
        prop = group.find(dav("prop"))
        if prop is not None:
            properties.append(prop)
    return properties
