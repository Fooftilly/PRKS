# PDF reader

This file is part of [DESIGN.md](../../DESIGN.md) and has the same authority.

## Page numbering

The Page numbering dialog (`#page-labels-modal`) edits the page labels of one PDF. It is a feature dialog in the Vue modal host.

- The dialog states the PDF page the reader is on and its label.
- Each range has **PDF page**, **Prefix** (**Text** for text-only labels), **Start at** and six **Numbers** samples. Use one radio group per range. Keep × at the end of the input row and name it for the starting PDF page. On phones the samples sit below the fields.
- **Number from here**, **Label this page** and **Add range** are secondary buttons above the ranges. The first has the initial focus.
- **Preview** lists what each range labels (`PDF pages 5 to 12: 1 to 8`). It changes with each edit and before a save.
- A row error is inline under its row and disables Save. A quick action keeps a row with an error as typed. Labels on more than one page are a warning, not an error.
- **Use the labels of the uploaded PDF** and **Remove all ranges** are secondary buttons under the preview. The first shows for a saved custom numbering, for a PDF whose own labels PRKS shows, and for a draft that does not ask for the labels of the uploaded PDF. It is an intent: only a draft taken from the uploaded PDF and left as taken saves as those labels. **Remove all ranges** always saves an empty numbering, also when PRKS shows no labels of the uploaded PDF. It stays available until the draft is that empty numbering, because a PDF can hold labels that PRKS does not show.
- **Remove**, **Remove all ranges** and **Use the labels of the uploaded PDF** change the draft only. **Save** is the one action that stores it, and the uploaded file keeps its own labels. None of them is a destructive action, so none takes the danger treatment.
- Every save writes the labels into the stored PDF. The dialog states this in one secondary line. It MUST NOT offer a control to turn the write off.
- Save is the one primary button. A refused save shows the reason inline and keeps the draft. A save that lost a race reads the current numbering and says so. A save without an answer reads the numbering and reports what PRKS holds. The save counts as stored only when PRKS holds the same kind of numbering for the same PDF: the labels of the uploaded PDF for that intent, or a custom numbering with the same ranges. A server failure (status 500 or higher) and an answer the editor cannot read count as no answer.
