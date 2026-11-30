"""Shared HTTP security primitives for the local WeChat connector clients."""
from urllib.request import HTTPRedirectHandler


class NoRedirect(HTTPRedirectHandler):
    """Reject redirects so bearer credentials are never forwarded to another URL."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None
