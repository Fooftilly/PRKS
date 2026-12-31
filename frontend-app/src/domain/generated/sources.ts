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
    "written": [],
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
  },
  {
    "id": "arxiv",
    "name": "arXiv",
    "nameInText": "arXiv",
    "hosts": [
      "arxiv.org",
      "www.arxiv.org",
      "export.arxiv.org"
    ],
    "addresses": [
      {
        "path": "(?:abs|pdf|html|format)/(\\d{4}\\.\\d{4,5}(?:v[1-9]\\d{0,2})?)(?:\\.pdf)?",
        "id": "{1}",
        "query": ""
      },
      {
        "path": "(?:abs|pdf|html|format)/([a-z]+(?:-[a-z]+)*)(?:\\.[A-Za-z-]+)?/(\\d{7}(?:v[1-9]\\d{0,2})?)(?:\\.pdf)?",
        "id": "{1}/{2}",
        "query": ""
      }
    ],
    "written": [
      {
        "path": "(?:[aA][rR][xX][iI][vV]: ?)?(\\d{4}\\.\\d{4,5}(?:v[1-9]\\d{0,2})?)",
        "id": "{1}"
      },
      {
        "path": "(?:[aA][rR][xX][iI][vV]: ?)?([a-z]+(?:-[a-z]+)*)(?:\\.[A-Za-z-]+)?/(\\d{7}(?:v[1-9]\\d{0,2})?)",
        "id": "{1}/{2}"
      },
      {
        "path": "(?:(?:https?://)?(?:dx\\.)?doi\\.org/|[dD][oO][iI]: ?)?10\\.48550/[aA][rR][xX][iI][vV]\\.(\\d{4}\\.\\d{4,5})",
        "id": "{1}"
      },
      {
        "path": "(?:(?:https?://)?(?:dx\\.)?doi\\.org/|[dD][oO][iI]: ?)?10\\.48550/[aA][rR][xX][iI][vV]\\.([a-z]+(?:-[a-z]+)*)/(\\d{7})",
        "id": "{1}/{2}"
      }
    ],
    "pattern": "(?:\\d{4}\\.\\d{4,5}|[a-z]+(?:-[a-z]+)*/\\d{7})(?:v[1-9]\\d{0,2})?",
    "page": "https://arxiv.org/abs/{id}",
    "saving": "automatic",
    "hasParts": false,
    "keepsDocType": false,
    "player": null
  }
]
