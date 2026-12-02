"""Shared HTTP security primitives for the local WeChat connector clients."""
import re
import urllib.parse
from urllib.request import HTTPRedirectHandler

MAX_LINK_LEN = 512
# Query/fragment parameter names that mark credential-bearing URLs. Two tiers
# keep camelCase composites covered without over-matching:
# - SUBSTR: high-specificity credential words match anywhere in the name
#   (authToken, clientSecret, secretKey, refreshToken, ... all hit).
# - PARAM: generic words (code, key, auth, session, ...) only match as whole
#   tokens separated by _ or -, so "classcode", "keyboard", and "author" stay safe.
SENSITIVE_SUBSTR = re.compile(
    r"token|secret|password|passwd|credential|cookie|jwt|bearer|oauth", re.I
)
SENSITIVE_PARAM = re.compile(
    r"(?:^|[_-])(?:auth|authorization|session|sessionid|sid|sig|signature|sas|"
    r"apikey|api[_-]?key|api[_-]?secret|code|key|pass|pwd)(?:$|[_-])",
    re.I,
)
PERCENT_INVALID = re.compile(r"%(?![0-9A-Fa-f]{2})")


class NoRedirect(HTTPRedirectHandler):
    """Reject redirects so bearer credentials are never forwarded to another URL."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def has_sensitive_params(raw: str) -> bool:
    """True when a query/fragment carries a credential-style parameter name."""
    for piece in re.split(r"[&;]", raw):
        if not piece:
            continue
        raw_name = piece.split("=", 1)[0]
        # Malformed percent-encoding is treated as unvalidatable and dropped,
        # matching the JavaScript contract's decode failure behaviour.
        if PERCENT_INVALID.search(raw_name):
            return True
        try:
            # errors="strict" mirrors JavaScript decodeURIComponent: byte
            # sequences that are not valid UTF-8 (e.g. %FF) raise instead of
            # being replaced, so both ends reject the same URLs.
            name = urllib.parse.unquote(raw_name, errors="strict").strip()
        except UnicodeDecodeError:
            return True
        if name and (SENSITIVE_SUBSTR.search(name) or SENSITIVE_PARAM.search(name)):
            return True
    return False


def is_safe_https_url(url: str) -> bool:
    """Validate that url is a bounded HTTPS URL without credentials or secret params."""
    if not isinstance(url, str) or not 12 <= len(url) <= MAX_LINK_LEN:
        return False
    if any(ord(ch) < 0x20 or ch == "\x7f" or ch.isspace() for ch in url):
        return False
    try:
        parts = urllib.parse.urlsplit(url)
        port = parts.port
    except ValueError:
        return False
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
        return False
    if port is not None and not 0 <= port <= 65535:
        return False
    if has_sensitive_params(parts.query) or has_sensitive_params(parts.fragment):
        return False
    return True
