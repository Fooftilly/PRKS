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
    "otherPages": [],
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
        "path": "(?:abs|pdf|html|format)/([0-9]{4}\\.[0-9]{4,5}(?:v[1-9][0-9]{0,2})?)(?:\\.pdf)?",
        "id": "{1}",
        "query": ""
      },
      {
        "path": "(?:abs|pdf|html|format)/([a-z]+(?:-[a-z]+)*)(?:\\.[A-Za-z-]+)?/([0-9]{7}(?:v[1-9][0-9]{0,2})?)(?:\\.pdf)?",
        "id": "{1}/{2}",
        "query": ""
      }
    ],
    "written": [
      {
        "path": "(?:[aA][rR][xX][iI][vV]: ?)?([0-9]{4}\\.[0-9]{4,5}(?:v[1-9][0-9]{0,2})?)",
        "id": "{1}"
      },
      {
        "path": "(?:[aA][rR][xX][iI][vV]: ?)?([a-z]+(?:-[a-z]+)*)(?:\\.[A-Za-z-]+)?/([0-9]{7}(?:v[1-9][0-9]{0,2})?)",
        "id": "{1}/{2}"
      },
      {
        "path": "10\\.48550/[aA][rR][xX][iI][vV]\\.([0-9]{4}\\.[0-9]{4,5})",
        "id": "{1}"
      },
      {
        "path": "10\\.48550/[aA][rR][xX][iI][vV]\\.([a-z]+(?:-[a-z]+)*)/([0-9]{7})",
        "id": "{1}/{2}"
      }
    ],
    "pattern": "(?:[0-9]{4}\\.[0-9]{4,5}|[a-z]+(?:-[a-z]+)*/[0-9]{7})(?:v[1-9][0-9]{0,2})?",
    "page": "https://arxiv.org/abs/{id}",
    "otherPages": [],
    "saving": "automatic",
    "hasParts": false,
    "keepsDocType": false,
    "player": null
  },
  {
    "id": "gallica",
    "name": "Gallica",
    "nameInText": "Gallica",
    "hosts": [
      "gallica.bnf.fr",
      "openapi.bnf.fr"
    ],
    "addresses": [
      {
        "path": "ark%3A/?12148/([a-z][a-z0-9]{5,39}/date[0-9]{0,8})(?:[^0-9].*)?",
        "id": "{1}",
        "query": ""
      },
      {
        "path": "ark%3A/?12148/([a-z][a-z0-9]{5,39})(?:[./].*)?",
        "id": "{1}",
        "query": ""
      }
    ],
    "written": [
      {
        "path": "ark:/?12148/([a-z][a-z0-9]{5,39}/date[0-9]{0,8})(?:[^0-9 ][^ ]*)?",
        "id": "{1}"
      },
      {
        "path": "ark:/?12148/(b[a-z0-9]{5,39})(?:[./][^ ]*)?",
        "id": "{1}"
      }
    ],
    "pattern": "[a-z][a-z0-9]{5,39}(?:/date[0-9]{0,8})?",
    "page": "https://gallica.bnf.fr/ark:/12148/{id}",
    "otherPages": [],
    "saving": "by_hand",
    "hasParts": false,
    "keepsDocType": false,
    "player": null
  },
  {
    "id": "hathitrust",
    "name": "HathiTrust",
    "nameInText": "HathiTrust",
    "hosts": [
      "babel.hathitrust.org",
      "catalog.hathitrust.org",
      "hdl.handle.net"
    ],
    "addresses": [
      {
        "path": "(?:cgi|[Ss]hcgi)/(?:pt|ssd)(?:/search)?",
        "id": "{query}",
        "query": "id"
      },
      {
        "path": "Record/([0-9]{6,9})(?:\\.[a-z]+)?",
        "id": "{1}",
        "query": ""
      },
      {
        "path": "2027/(?!(?:heb|fulcrum|spo)\\.)([a-z][a-z0-9]{1,9})\\.ark%3A/([0-9]{5}/[A-Za-z0-9]+)",
        "id": "{1}.ark:/{2}",
        "query": ""
      },
      {
        "path": "2027/(?!(?:heb|fulcrum|spo)\\.)([a-z][a-z0-9]{1,9})\\.%24([A-Za-z0-9]+)",
        "id": "{1}.${2}",
        "query": ""
      },
      {
        "path": "2027/(?!(?:heb|fulcrum|spo)\\.)([a-z][a-z0-9]{1,9})\\.([A-Za-z0-9._-]+)",
        "id": "{1}.{2}",
        "query": ""
      }
    ],
    "written": [],
    "pattern": "[a-z][a-z0-9]{1,9}\\.(?:ark:/[0-9]{5}/[A-Za-z0-9]{1,40}|[$]?[A-Za-z0-9._-]{1,64})|[0-9]{6,9}",
    "page": "https://babel.hathitrust.org/cgi/pt?id={id}",
    "otherPages": [
      {
        "pattern": "[0-9]+",
        "page": "https://catalog.hathitrust.org/Record/{id}"
      }
    ],
    "saving": "by_hand",
    "hasParts": false,
    "keepsDocType": false,
    "player": null
  }
]
