"""The languages a Work can be written in, as ISO 639 codes.

The empty string means that nobody has said. The browser holds the same list
(``PRKS_WORK_LANGUAGES`` in ``frontend/js/work-metadata-state.js``) and names
each language itself.
"""

LANGUAGES = (
    "ar", "bg", "bs", "ca", "cs", "cu", "da", "de", "el", "en", "es", "et", "fa", "fi", "fr", "grc", "he", "hi", "hr",
    "hu", "it", "ja", "ko", "la", "lt", "lv", "mk", "nl", "no", "pl", "pt", "ro", "ru", "sa", "sk", "sl", "sq", "sr",
    "sv", "tr", "uk", "zh",
)
WORK_LANGUAGE_VALUES = frozenset(LANGUAGES) | {""}
