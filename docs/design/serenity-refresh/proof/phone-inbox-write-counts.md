# Phone Inbox: writes sent per gesture

One run of `app/apps/desktop/scripts/web-e2e-inbox-phone-serenity.mjs` (its `write-counts.json`): 390 × 844 with touch in light and dark, and 699 × 844 with a mouse for the 400 ms gestures and the taps. Each cell is the number of writes the page sent during that gesture, counted as they were sent. `main` is a build of `main`, whose phone Inbox is the full-screen list (it has no sheet, so the sheet's gestures have no `main` count); "list" and "sheet" are this branch's full-screen list and sheet. An empty cell: that gesture is not run there. File it and Still accurate mean one write on their first tap, and a press at 400 ms or later after a move means its one write; every other gesture means none. See `../README.md`, "Phone Inbox".

| Gesture | main, light | list, light | sheet, light | main, dark | list, dark | sheet, dark | main, light, mouse at 699 | list, light, mouse at 699 | sheet, light, mouse at 699 |
|---|---|---|---|---|---|---|---|---|---|
| double tap on Change (a page with a suggested type) at 50 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Change (a page with a suggested type) at 150 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Change (a page with a suggested type) at 250 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Change (a page with a suggested type) at 350 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Change (a page with a suggested type) at 450 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Change (a page with a suggested type) at 50 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Change (a page with a suggested type) at 150 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Change (a page with a suggested type) at 250 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Change (a page with a suggested type) at 350 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Change (a page with a suggested type) at 450 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on File it (a page with a suggested type) at 50 ms | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| double tap on File it (a page with a suggested type) at 150 ms | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| double tap on File it (a page with a suggested type) at 250 ms | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| double tap on File it (a page with a suggested type) at 350 ms | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| double tap on File it (a page with a suggested type) at 450 ms | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| triple tap on File it (a page with a suggested type) at 50 ms | 2 | 1 | 1 | 2 | 1 | 1 | 2 | 1 | 1 |
| triple tap on File it (a page with a suggested type) at 150 ms | 2 | 1 | 1 | 2 | 1 | 1 | 2 | 1 | 1 |
| triple tap on File it (a page with a suggested type) at 250 ms | 2 | 1 | 1 | 2 | 1 | 1 | 2 | 1 | 1 |
| triple tap on File it (a page with a suggested type) at 350 ms | 2 | 1 | 1 | 2 | 1 | 1 | 2 | 1 | 1 |
| triple tap on File it (a page with a suggested type) at 450 ms | 2 | 1 | 1 | 2 | 1 | 1 | 2 | 1 | 1 |
| double tap on Choose type (a page with no type) at 50 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Choose type (a page with no type) at 150 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Choose type (a page with no type) at 250 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Choose type (a page with no type) at 350 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Choose type (a page with no type) at 450 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Choose type (a page with no type) at 50 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Choose type (a page with no type) at 150 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Choose type (a page with no type) at 250 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Choose type (a page with no type) at 350 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Choose type (a page with no type) at 450 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Approve and publish (a page sent for approval) at 50 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Approve and publish (a page sent for approval) at 150 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Approve and publish (a page sent for approval) at 250 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Approve and publish (a page sent for approval) at 350 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Approve and publish (a page sent for approval) at 450 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Approve and publish (a page sent for approval) at 50 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Approve and publish (a page sent for approval) at 150 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Approve and publish (a page sent for approval) at 250 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Approve and publish (a page sent for approval) at 350 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Approve and publish (a page sent for approval) at 450 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Snooze (a page due a check) at 50 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Snooze (a page due a check) at 150 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Snooze (a page due a check) at 250 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Snooze (a page due a check) at 350 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Snooze (a page due a check) at 450 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Snooze (a page due a check) at 50 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Snooze (a page due a check) at 150 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Snooze (a page due a check) at 250 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Snooze (a page due a check) at 350 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| triple tap on Snooze (a page due a check) at 450 ms | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| double tap on Still accurate (a page due a check) at 50 ms | 2 | 1 | 1 | 2 | 1 | 1 | 2 | 1 | 1 |
| double tap on Still accurate (a page due a check) at 150 ms | 2 | 1 | 1 | 2 | 1 | 1 | 2 | 1 | 1 |
| double tap on Still accurate (a page due a check) at 250 ms | 2 | 1 | 1 | 2 | 1 | 1 | 2 | 1 | 1 |
| double tap on Still accurate (a page due a check) at 350 ms | 2 | 1 | 1 | 2 | 1 | 1 | 2 | 1 | 1 |
| double tap on Still accurate (a page due a check) at 450 ms | 2 | 1 | 1 | 2 | 1 | 1 | 2 | 1 | 1 |
| triple tap on Still accurate (a page due a check) at 50 ms | 3 | 1 | 1 | 3 | 1 | 1 | 3 | 1 | 1 |
| triple tap on Still accurate (a page due a check) at 150 ms | 3 | 1 | 1 | 3 | 1 | 1 | 3 | 1 | 1 |
| triple tap on Still accurate (a page due a check) at 250 ms | 3 | 1 | 1 | 3 | 1 | 1 | 3 | 1 | 1 |
| triple tap on Still accurate (a page due a check) at 350 ms | 3 | 1 | 1 | 3 | 1 | 1 | 3 | 1 | 1 |
| triple tap on Still accurate (a page due a check) at 450 ms | 3 | 1 | 1 | 3 | 1 | 1 | 3 | 1 | 1 |
| open Change (a page with a suggested type), then 60 ms later the above row's first word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Change (a page with a suggested type), then 100 ms later the above row's first word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Change (a page with a suggested type), then 60 ms later the above row's last word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Change (a page with a suggested type), then 100 ms later the above row's last word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Change (a page with a suggested type), then 60 ms later the below row's first word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Change (a page with a suggested type), then 100 ms later the below row's first word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Change (a page with a suggested type), then 60 ms later the below row's last word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Change (a page with a suggested type), then 100 ms later the below row's last word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Choose type (a page with no type), then 60 ms later the above row's first word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Choose type (a page with no type), then 100 ms later the above row's first word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Choose type (a page with no type), then 60 ms later the above row's last word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Choose type (a page with no type), then 100 ms later the above row's last word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Choose type (a page with no type), then 60 ms later the below row's first word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Choose type (a page with no type), then 100 ms later the below row's first word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Choose type (a page with no type), then 60 ms later the below row's last word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Choose type (a page with no type), then 100 ms later the below row's last word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Snooze (a page due a check), then 60 ms later the above row's first word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Snooze (a page due a check), then 100 ms later the above row's first word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Snooze (a page due a check), then 60 ms later the above row's last word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Snooze (a page due a check), then 100 ms later the above row's last word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Snooze (a page due a check), then 60 ms later the below row's first word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Snooze (a page due a check), then 100 ms later the below row's first word | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Snooze (a page due a check), then 60 ms later the below row's last word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Snooze (a page due a check), then 100 ms later the below row's last word | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| open Change, close it, then 60 ms later where the row below's write was | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| open Change, close it, then File it pressed at 60 ms | 1 | 0 | 0 | 1 | 0 | 0 | 1 | 0 | 0 |
| open Change, close it, then File it pressed at 150 ms | 1 | 0 | 0 | 1 | 0 | 0 | 1 | 0 | 0 |
| open Change, close it, then File it pressed at 250 ms | 1 | 0 | 0 | 1 | 0 | 0 | 1 | 0 | 0 |
| open Change, close it, then File it pressed at 350 ms | 1 | 0 | 0 | 1 | 0 | 0 | 1 | 0 | 0 |
| open Change, close it, then File it pressed at 350 ms, released at 500 ms | 1 | 0 | 0 | 1 | 0 | 0 | 1 | 0 | 0 |
| open Change, close it, then File it pressed at 450 ms | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| open Change, close it, then File it pressed at 1500 ms | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| open Change, close it, then File it pressed at 5000 ms | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 | 1 |
| a tap on the hairline | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| a tap on the gap | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| a tap on the padding | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| a tap on the chip-gap | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| a tap on the under-chips | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| Enter held on Change | 1 | 0 | 0 | 1 | 0 | 0 |  |  |  |
| Enter held on Approve and publish | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| Enter held on File it | 1 | 1 | 1 | 1 | 1 | 1 |  |  |  |
| Tab held from a row | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| Back with a row open | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| Forward with a row open | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| resize to 1280 and back with a row open | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| Ctrl/Cmd K with a row open | 0 | 0 | 0 | 0 | 0 | 0 |  |  |  |
| File it, then a double tap on its toast's Dismiss | 1 | 1 | 1 | 1 | 1 | 1 |  |  |  |
| close the sheet by its handle, then the page's Helpful pressed at 60 ms |  |  | 0 |  |  | 0 |  |  | 0 |
| close the sheet by its handle, then the page's Helpful pressed at 150 ms |  |  | 0 |  |  | 0 |  |  | 0 |
| close the sheet by its handle, then the page's Helpful pressed at 250 ms |  |  | 0 |  |  | 0 |  |  | 0 |
| close the sheet by its handle, then the page's Helpful pressed at 350 ms |  |  | 0 |  |  | 0 |  |  | 0 |
| close the sheet by its handle, then the page's Helpful pressed at 350 ms, released at 500 ms |  |  | 0 |  |  | 0 |  |  | 0 |
| close the sheet by its handle, then the page's Helpful pressed at 450 ms |  |  | 1 |  |  | 1 |  |  | 1 |
| close the sheet by its handle, then the page's Helpful pressed at 1500 ms |  |  | 1 |  |  | 1 |  |  | 1 |
| close the sheet by its handle, then the page's Helpful pressed at 5000 ms |  |  | 1 |  |  | 1 |  |  | 1 |
| double tap on the dim, over the page's thumbs |  |  | 0 |  |  | 0 |  |  | 0 |
| triple tap on the dim, over the page's thumbs |  |  | 0 |  |  | 0 |  |  | 0 |
| double tap on the sidebar's Inbox over a page at 60 ms |  |  | 0 |  |  | 0 |  |  | 0 |
| double tap on the sidebar's Inbox over a page at 150 ms |  |  | 0 |  |  | 0 |  |  | 0 |
| double tap on the sidebar's Inbox over a page at 350 ms |  |  | 0 |  |  | 0 |  |  | 0 |

## Slow writes and re-reads (review round 2)

The same run's `class-cases.json`: 390 × 844 with touch, light. Each write is held at the browser; the presses are timed on the page's clock from the moment the written row turned done (or, for a re-read, the rows changed). Each cell is the number of writes the presses sent, never counting the held write itself. See `../README.md`, "Slow writes, re-reads and another tab".

| Case | Presses | list | sheet |
|---|---|---|---|
| File it: where its write was, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| File it: the row below's write word, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| File it: the row above's write word, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| File it: nothing open, the row below's File it at 50 ms | 1 | 1 (writes that row) | 1 (writes that row) |
| File it: nothing open, the row below's File it at 450 ms | 1 | 1 (writes that row) | 1 (writes that row) |
| the review's steps, File it: the spot below at 50 ms | 1 | 1 (the word there all along (File it)) | 1 (the word there all along (File it)) |
| the review's steps, File it: the spot below at 87 ms | 1 | 1 (the word there all along (File it)) | 1 (the word there all along (File it)) |
| Leave without a type: where its write was, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Leave without a type: the row below's write word, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Leave without a type: the row above's write word, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Leave without a type: nothing open, the row below's File it at 50 ms | 1 | 1 (writes that row) | 1 (writes that row) |
| Leave without a type: nothing open, the row below's File it at 450 ms | 1 | 1 (writes that row) | 1 (writes that row) |
| Snooze: where its write was, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Snooze: the row below's write word, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Snooze: the row above's write word, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Snooze: nothing open, the row below's Still accurate at 50 ms | 1 | 1 (writes that row) | 1 (writes that row) |
| Snooze: nothing open, the row below's Still accurate at 450 ms | 1 | 1 (writes that row) | 1 (writes that row) |
| Still accurate: where its write was, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Still accurate: the row below's write word, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Still accurate: the row above's write word, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Still accurate: nothing open, the row below's Still accurate at 50 ms | 1 | 1 (writes that row) | 1 (writes that row) |
| Still accurate: nothing open, the row below's Still accurate at 450 ms | 1 | 1 (writes that row) | 1 (writes that row) |
| the review's steps, Still accurate: the spot below at 50 ms | 1 | 1 (the word there all along (Still accurate)) | 1 (the word there all along (Still accurate)) |
| the review's steps, Still accurate: the spot below at 87 ms | 1 | 1 (the word there all along (Still accurate)) | 1 (the word there all along (Still accurate)) |
| Publish: where its write was, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Publish: the row below's write word, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Publish: the row above's write word, a row two away open, at 50/100/200/350 ms | 4 | 0 | 0 |
| Publish: nothing open, the row below's Still accurate at 50 ms | 1 | 1 (writes that row) | 1 (writes that row) |
| Publish: nothing open, the row below's Still accurate at 450 ms | 1 | 1 (writes that row) | 1 (writes that row) |
| a re-read takes out a page above the finger, Still accurate pressed at 60 ms | 1 | 0, seen at 64 ms | 0, seen at 62 ms |
| a re-read takes out a page above the finger, Still accurate pressed at 150 ms | 1 | 0, seen at 156 ms | 0, seen at 153 ms |
| a re-read takes out a page above the finger, Still accurate pressed at 350 ms | 1 | 0, seen at 356 ms | 0, seen at 352 ms |
| a re-read takes out a page above the finger, Still accurate pressed at 450 ms | 1 | 1, seen at 453 ms | 1, seen at 455 ms |
| a re-read adds a page above the finger, Still accurate pressed at 60 ms | 1 | 0, seen at 63 ms | 0, seen at 62 ms |
| a re-read adds a page above the finger, Still accurate pressed at 150 ms | 1 | 0, seen at 152 ms | 0, seen at 152 ms |
| a re-read adds a page above the finger, Still accurate pressed at 350 ms | 1 | 0, seen at 353 ms | 0, seen at 353 ms |
| a re-read adds a page above the finger, Still accurate pressed at 450 ms | 1 | 1, seen at 453 ms | 1, seen at 453 ms |
