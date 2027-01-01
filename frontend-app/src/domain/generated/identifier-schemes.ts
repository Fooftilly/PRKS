// Written by scripts/write_sources.py from backend/domain/identifiers/schemes.json. Do not edit.
export const SCHEMES = [
  {
    "key": "doi",
    "for": "file",
    "pattern": "10\\.[0-9]+(?:\\.[0-9]+)*/[^\\s\\x00-\\x1f\\x7f-\\x9f]+",
    "address": "https://doi.org/{0}",
    "addresses": [
      {
        "at": "(?:(?:www|dx)\\.)?doi\\.org/(.+)",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [
      "doi"
    ],
    "bare": ".+",
    "check": ""
  },
  {
    "key": "arxiv",
    "for": "file",
    "pattern": "(?:0[7-9]|1[0-4])(?:0[1-9]|1[0-2])\\.[0-9]{4}|(?:1[5-9]|[2-9][0-9])(?:0[1-9]|1[0-2])\\.[0-9]{5}|[a-z]+(?:-[a-z]+)*/[0-9]{2}(?:0[1-9]|1[0-2])[0-9]{3}",
    "address": "https://arxiv.org/abs/{0}",
    "addresses": [
      {
        "at": "(?:(?:www|export)\\.)?arxiv\\.org/(?:abs|pdf|html|format|e-print)/(.+?)(?:\\.pdf)?/?",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [
      "arxiv"
    ],
    "bare": ".+",
    "check": ""
  },
  {
    "key": "isbn",
    "for": "file",
    "pattern": "97[89][0-9]{10}",
    "address": "https://openlibrary.org/isbn/{0}",
    "addresses": [
      {
        "at": "(?:www\\.)?openlibrary\\.org/isbn/([0-9Xx-]+)/?",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [
      "isbn-13",
      "isbn-10",
      "isbn"
    ],
    "bare": ".+",
    "check": "isbn"
  },
  {
    "key": "wikipedia",
    "for": "person",
    "pattern": "((?!www:)[a-z]{2,3}(?:-[a-z]{2,12}){0,2}|simple):(?!(?:.*/)?\\.{1,2}(?:/|$))([^#<>\\[\\]{}|_\\s][^#<>\\[\\]{}|\\s]{0,254})",
    "address": "https://{1}.wikipedia.org/wiki/{2}",
    "addresses": [
      {
        "at": "([a-z-]+)(?:\\.m)?\\.wikipedia\\.org/(?:wiki|[a-z]{2}-[a-z]{2,4})/(.+)",
        "id": "{1}:{2}",
        "query": ""
      },
      {
        "at": "([a-z-]+)(?:\\.m)?\\.wikipedia\\.org/w/index\\.php",
        "id": "{1}:{query}",
        "query": "title"
      }
    ],
    "labels": [],
    "bare": "",
    "check": ""
  },
  {
    "key": "wikidata",
    "for": "person",
    "pattern": "Q[1-9][0-9]*",
    "address": "https://www.wikidata.org/wiki/{0}",
    "addresses": [
      {
        "at": "(?:(?:www|m)\\.)?wikidata\\.org/(?:wiki|entity)/([Qq][0-9]+)",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [
      "wikidata"
    ],
    "bare": ".+",
    "check": ""
  },
  {
    "key": "sep",
    "for": "person",
    "pattern": "[a-z0-9]+(?:-[a-z0-9]+)*",
    "address": "https://plato.stanford.edu/entries/{0}/",
    "addresses": [
      {
        "at": "plato\\.stanford\\.edu/(?:archives/[A-Za-z]{3,4}[0-9]{4}/)?entries/([^/]+)(?:/.*)?",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [],
    "bare": "",
    "check": ""
  },
  {
    "key": "iep",
    "for": "person",
    "pattern": "(?=.{3})[a-z0-9]+(?:-[a-z0-9]+)*",
    "address": "https://iep.utm.edu/{0}/",
    "addresses": [
      {
        "at": "(?:www\\.)?iep\\.utm\\.edu/([^/]+)/?",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [],
    "bare": "",
    "check": ""
  },
  {
    "key": "philpeople",
    "for": "person",
    "pattern": "[a-z0-9]+(?:-[a-z0-9]+)*",
    "address": "https://philpeople.org/profiles/{0}",
    "addresses": [
      {
        "at": "(?:www\\.)?philpeople\\.org/profiles/([^/]+)(?:/.*)?",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [],
    "bare": "",
    "check": ""
  },
  {
    "key": "orcid",
    "for": "person",
    "pattern": "(?:[0-9]{4}-){3}[0-9]{3}[0-9X]",
    "address": "https://orcid.org/{0}",
    "addresses": [
      {
        "at": "(?:www\\.)?orcid\\.org/([0-9Xx -]+)/?",
        "id": "{1}",
        "query": ""
      },
      {
        "at": "orcid\\.org/my-orcid",
        "id": "{query}",
        "query": "orcid"
      }
    ],
    "labels": [
      "orcid id",
      "orcid"
    ],
    "bare": "0000-000(?:1-[5-9]|2-[0-9]|3-[0-4])[0-9]{3}-.+|0009-000[0-9]-.+",
    "check": "mod11-2"
  },
  {
    "key": "isni",
    "for": "person",
    "pattern": "[0-9]{15}[0-9X]",
    "address": "https://isni.org/isni/{0}",
    "addresses": [
      {
        "at": "(?:www\\.)?isni\\.org/isni/([0-9Xx -]+)/?",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [
      "isni"
    ],
    "bare": ".+",
    "check": "mod11-2"
  },
  {
    "key": "openalex",
    "for": "person",
    "pattern": "A[1-9][0-9]*",
    "address": "https://openalex.org/{0}",
    "addresses": [
      {
        "at": "(?:(?:www|api|explore)\\.)?openalex\\.org/(?:authors/|people/)?([Aa][0-9]+)/?",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [
      "openalex"
    ],
    "bare": "A[0-9]{8,}",
    "check": ""
  },
  {
    "key": "semantic_scholar",
    "for": "person",
    "pattern": "[1-9][0-9]*",
    "address": "https://www.semanticscholar.org/author/-/{0}",
    "addresses": [
      {
        "at": "(?:www\\.)?semanticscholar\\.org/author/(?:[^/]+/)?([0-9]+)/?",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [],
    "bare": "",
    "check": ""
  },
  {
    "key": "google_scholar",
    "for": "person",
    "pattern": "[A-Za-z0-9_-]{12}",
    "address": "https://scholar.google.com/citations?user={0}",
    "addresses": [
      {
        "at": "scholar\\.google\\.(?:com(?:\\.(?:af|ag|ar|au|bd|bh|bn|bo|br|bz|co|cu|cy|do|ec|eg|et|fj|gh|gi|gt|hk|jm|kh|kw|lb|ly|mm|mt|mx|my|na|ng|ni|np|om|pa|pe|pg|ph|pk|pr|py|qa|sa|sb|sg|sl|sv|tj|tr|tw|ua|uy|vc|vn))?|co\\.(?:ao|bw|ck|cr|id|il|in|jp|ke|kr|ls|ma|mz|nz|th|tz|ug|uk|uz|ve|vi|za|zm|zw)|ad|ae|al|am|as|at|az|ba|be|bf|bg|bi|bj|bs|bt|by|ca|cat|cd|cf|cg|ch|ci|cl|cm|cn|cv|cz|de|dj|dk|dm|dz|ee|es|fi|fm|fr|ga|ge|gg|gl|gm|gr|gy|hn|hr|ht|hu|ie|im|iq|is|it|je|jo|kg|ki|kz|la|li|lk|lt|lu|lv|md|me|mg|mk|ml|mn|mu|mv|mw|ne|nl|no|nr|nu|pl|pn|ps|pt|ro|rs|ru|rw|sc|se|sh|si|sk|sm|sn|so|sr|st|td|tg|tl|tm|tn|to|tt|vu|ws)/citations",
        "id": "{query}",
        "query": "user"
      }
    ],
    "labels": [],
    "bare": "",
    "check": ""
  },
  {
    "key": "viaf",
    "for": "person",
    "pattern": "[1-9][0-9]{1,21}",
    "address": "https://viaf.org/viaf/{0}",
    "addresses": [
      {
        "at": "(?:www\\.)?viaf\\.org/(?:[a-z]{2}/)?viaf/([0-9]+)(?:/.*)?",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [
      "viaf"
    ],
    "bare": "",
    "check": ""
  },
  {
    "key": "loc",
    "for": "person",
    "pattern": "n[a-z]?[0-9]{8}(?:[0-9]{2})?",
    "address": "https://id.loc.gov/authorities/names/{0}",
    "addresses": [
      {
        "at": "id\\.loc\\.gov/(?:authorities/names|rwo/agents)/([a-z0-9]+)(?:\\.[a-z.]+)?/?",
        "id": "{1}",
        "query": ""
      },
      {
        "at": "lccn\\.loc\\.gov/([a-z0-9]+)/?",
        "id": "{1}",
        "query": ""
      }
    ],
    "labels": [
      "lccn"
    ],
    "bare": ".+",
    "check": ""
  }
] as const
