// Written by scripts/write_sources.py from backend/domain/sources. Do not edit.
import type { SourceRules } from '../sources'

export const SOURCES: readonly SourceRules[] = [
  {
    "id": "archive",
    "name": "Internet Archive",
    "nameInText": "the Internet Archive",
    "hosts": [
      "archive.org",
      "www.archive.org"
    ],
    "addresses": [
      {
        "path": "(?:details|embed)/([^/]+)/(?!page(?:/|$))([^/]+(?:/[^/]+)*)",
        "id": "{1}/{2}",
        "query": ""
      },
      {
        "path": "(?:details|embed)/([^/]+)(?:/page(?:/.*)?)?",
        "id": "{1}",
        "query": ""
      },
      {
        "path": "(?:download|stream)/([^/]+)(?:/.*)?",
        "id": "{1}",
        "query": ""
      }
    ],
    "pattern": "(?!.*/\\.{1,2}(?:/|$))[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:/(?:[A-Za-z0-9._~-]|%[0-9A-F]{2})+)*",
    "page": "https://archive.org/details/{id}",
    "saving": "automatic",
    "hasParts": true,
    "keepsDocType": true,
    "player": {
      "address": "https://archive.org/embed/{id}",
      "whole": "playlist=1",
      "autoplay": "autoplay=1",
      "start": "start={seconds}"
    }
  }
]
