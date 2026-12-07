"""Research Projects (#315): an inquiry, its questions and open problems, and links to research records.

The tables are ``backend/db/schema/180_research_projects.sql``; the model and
its boundaries are ``docs/research-projects.md``. Modules: ``rules`` (pure
field rules), ``projects`` (catalog, detail, Project fields), ``questions``,
``links`` and ``commands`` (what ``backend/api/projects.py`` calls).

Lock order inside one Library command: the Project row, then the rows a
link names (``FOR KEY SHARE``). A Work or Person merge holds its records
first and then writes links without the Project lock; a link add is
SERIALIZABLE, so the two never lose a row.
"""
