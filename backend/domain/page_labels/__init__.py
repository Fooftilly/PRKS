"""PDF page labels of an Asset (#446).

A page label is the identifier printed on a page; the page index is its
position in the file and stays the only navigation coordinate.
:mod:`.rules` holds the range model and the label of a page, :mod:`.store`
the rows, :mod:`.materialize` the write of the labels into the working PDF
bytes, and :mod:`.commands` what ``backend/api/page_labels.py`` calls.
"""
