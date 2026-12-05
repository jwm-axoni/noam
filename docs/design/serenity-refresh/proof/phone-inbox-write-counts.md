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
| a re-read takes out a page above the finger, Still accurate pressed at 60 ms | 1 | 0, seen at 63 ms | 0, seen at 63 ms |
| a re-read takes out a page above the finger, Still accurate pressed at 150 ms | 1 | 0, seen at 156 ms | 0, seen at 157 ms |
| a re-read takes out a page above the finger, Still accurate pressed at 350 ms | 1 | 0, seen at 355 ms | 0, seen at 355 ms |
| a re-read takes out a page above the finger, Still accurate pressed at 450 ms | 1 | 1, seen at 455 ms | 1, seen at 455 ms |
| a re-read adds a page above the finger, Still accurate pressed at 60 ms | 1 | 0, seen at 63 ms | 0, seen at 64 ms |
| a re-read adds a page above the finger, Still accurate pressed at 150 ms | 1 | 0, seen at 155 ms | 0, seen at 156 ms |
| a re-read adds a page above the finger, Still accurate pressed at 350 ms | 1 | 0, seen at 355 ms | 0, seen at 355 ms |
| a re-read adds a page above the finger, Still accurate pressed at 450 ms | 1 | 1, seen at 456 ms | 1, seen at 455 ms |

## What is under the finger (review round 3)

The same run's `under-cases.json`: each press, the time the page saw it after the change, the writes it sent and the word it landed on. See `../README.md`, "What is under the finger".

| Mode | Where | What changed | Asked | Seen | Writes | Under the finger |
|---|---|---|---|---|---|---|
| light touch | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 15 ms | 20 ms | 0 | File it |
| light touch | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 45 ms | 50 ms | 0 | File it |
| light touch | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 150 ms | 155 ms | 0 | File it |
| light touch | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 350 ms | 355 ms | 0 | File it |
| light touch | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 450 ms | 455 ms | 1 | File it |
| light touch | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 15 ms | 17 ms | 0 | File it |
| light touch | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 45 ms | 50 ms | 0 | File it |
| light touch | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 150 ms | 156 ms | 0 | File it |
| light touch | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 350 ms | 355 ms | 0 | File it |
| light touch | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 450 ms | 456 ms | 1 | File it |
| dark touch | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 45 ms | 51 ms | 0 | File it |
| dark touch | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 350 ms | 355 ms | 0 | File it |
| dark touch | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 450 ms | 454 ms | 1 | File it |
| dark touch | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 45 ms | 49 ms | 0 | File it |
| dark touch | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 350 ms | 355 ms | 0 | File it |
| dark touch | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 450 ms | 456 ms | 1 | File it |
| light mouse | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 45 ms | 51 ms | 0 | File it |
| light mouse | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 350 ms | 368 ms | 0 | File it |
| light mouse | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 450 ms | 468 ms | 1 | File it |
| light mouse | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 45 ms | 66 ms | 0 | File it |
| light mouse | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 350 ms | 368 ms | 0 | File it |
| light mouse | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 450 ms | 468 ms | 1 | File it |
| dark mouse | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 45 ms | 68 ms | 0 | File it |
| dark mouse | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 350 ms | 368 ms | 0 | File it |
| dark mouse | list | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 450 ms | 469 ms | 1 | File it |
| dark mouse | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 45 ms | 67 ms | 0 | File it |
| dark mouse | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 350 ms | 366 ms | 0 | File it |
| dark mouse | sheet | the window shrinks from 844 to 490 px tall (finding 1: the sheet moves up) | 450 ms | 463 ms | 1 | File it |
| light touch | list | a rotation that stays a phone, 390 x 690 to 690 x 390 | 45 ms | 49 ms | 0 | File it |
| light touch | list | a rotation that stays a phone, 390 x 690 to 690 x 390 | 350 ms | 353 ms | 0 | File it |
| light touch | list | a rotation that stays a phone, 390 x 690 to 690 x 390 | 450 ms | 455 ms | 1 | File it |
| light touch | sheet | a rotation that stays a phone, 390 x 690 to 690 x 390 | 45 ms | 48 ms | 0 | File it |
| light touch | sheet | a rotation that stays a phone, 390 x 690 to 690 x 390 | 350 ms | 353 ms | 0 | File it |
| light touch | sheet | a rotation that stays a phone, 390 x 690 to 690 x 390 | 450 ms | 454 ms | 1 | File it |
| light touch | list | a rotation past 700 px, 390 x 844 to 844 x 390, then the desktop column's File it (the page gate holds it) | 45 ms | 46 ms | 0 | File it |
| light touch | list | a rotation past 700 px, 390 x 844 to 844 x 390, then the desktop column's File it (the page gate holds it) | 350 ms | 352 ms | 0 | File it |
| light touch | list | a rotation past 700 px, 390 x 844 to 844 x 390, then the desktop column's File it (the page gate holds it) | 450 ms | 455 ms | 1 | File it |
| light touch | sheet | a rotation past 700 px, 390 x 844 to 844 x 390, then the desktop column's File it (the page gate holds it) | 45 ms | 48 ms | 0 | File it |
| light touch | sheet | a rotation past 700 px, 390 x 844 to 844 x 390, then the desktop column's File it (the page gate holds it) | 350 ms | 353 ms | 0 | File it |
| light touch | sheet | a rotation past 700 px, 390 x 844 to 844 x 390, then the desktop column's File it (the page gate holds it) | 450 ms | 455 ms | 1 | File it |
| light touch | list | the page zooms to 105% (no resize event) | 45 ms | 49 ms | 0 | File it |
| light touch | list | the page zooms to 105% (no resize event) | 350 ms | 352 ms | 0 | File it |
| light touch | list | the page zooms to 105% (no resize event) | 450 ms | 456 ms | 1 | File it |
| light touch | sheet | the page zooms to 105% (no resize event) | 45 ms | 47 ms | 0 | File it |
| light touch | sheet | the page zooms to 105% (no resize event) | 350 ms | 354 ms | 0 | File it |
| light touch | sheet | the page zooms to 105% (no resize event) | 450 ms | 454 ms | 1 | File it |
| light touch | list | the Inbox itself moves: the list pushed 16 px down by a bar above it, the sheet's top 20% lower | 45 ms | 48 ms | 0 | File it |
| light touch | list | the Inbox itself moves: the list pushed 16 px down by a bar above it, the sheet's top 20% lower | 350 ms | 353 ms | 0 | File it |
| light touch | list | the Inbox itself moves: the list pushed 16 px down by a bar above it, the sheet's top 20% lower | 450 ms | 454 ms | 1 | File it |
| light touch | sheet | the Inbox itself moves: the list pushed 16 px down by a bar above it, the sheet's top 20% lower | 45 ms | 49 ms | 0 | File it |
| light touch | sheet | the Inbox itself moves: the list pushed 16 px down by a bar above it, the sheet's top 20% lower | 350 ms | 354 ms | 0 | File it |
| light touch | sheet | the Inbox itself moves: the list pushed 16 px down by a bar above it, the sheet's top 20% lower | 450 ms | 454 ms | 1 | File it |
| light touch | list | something above the list grows: the tabs 16 px taller | 45 ms | 48 ms | 0 | File it |
| light touch | list | something above the list grows: the tabs 16 px taller | 350 ms | 352 ms | 0 | File it |
| light touch | list | something above the list grows: the tabs 16 px taller | 450 ms | 456 ms | 1 | File it |
| light touch | sheet | something above the list grows: the tabs 16 px taller | 45 ms | 48 ms | 0 | File it |
| light touch | sheet | something above the list grows: the tabs 16 px taller | 350 ms | 355 ms | 0 | File it |
| light touch | sheet | something above the list grows: the tabs 16 px taller | 450 ms | 453 ms | 1 | File it |
| light touch | sheet | the page under the sheet grows 120 px (nothing on the sheet moves: a press acts at once) | 45 ms | 50 ms | 1 | File it |
| light touch | sheet | the page under the sheet grows 120 px (nothing on the sheet moves: a press acts at once) | 350 ms | 352 ms | 1 | File it |
| light touch | sheet | the page under the sheet grows 120 px (nothing on the sheet moves: a press acts at once) | 450 ms | 455 ms | 1 | File it |
| light touch | list | an overlay over a File it is taken away (any menu, window or layer) | 45 ms | 48 ms | 0 | File it |
| light touch | list | an overlay over a File it is taken away (any menu, window or layer) | 350 ms | 354 ms | 0 | File it |
| light touch | list | an overlay over a File it is taken away (any menu, window or layer) | 450 ms | 454 ms | 1 | File it |
| light touch | sheet | an overlay over a File it is taken away (any menu, window or layer) | 45 ms | 49 ms | 0 | File it |
| light touch | sheet | an overlay over a File it is taken away (any menu, window or layer) | 350 ms | 354 ms | 0 | File it |
| light touch | sheet | an overlay over a File it is taken away (any menu, window or layer) | 450 ms | 454 ms | 1 | File it |
| light mouse | list | an overlay over a File it is taken away (any menu, window or layer) | 45 ms | 53 ms | 0 | File it |
| light mouse | list | an overlay over a File it is taken away (any menu, window or layer) | 350 ms | 369 ms | 0 | File it |
| light mouse | list | an overlay over a File it is taken away (any menu, window or layer) | 450 ms | 467 ms | 1 | File it |
| light mouse | sheet | an overlay over a File it is taken away (any menu, window or layer) | 45 ms | 63 ms | 0 | File it |
| light mouse | sheet | an overlay over a File it is taken away (any menu, window or layer) | 350 ms | 359 ms | 0 | File it |
| light mouse | sheet | an overlay over a File it is taken away (any menu, window or layer) | 450 ms | 460 ms | 1 | File it |
| light touch | list | the sidebar sheet over the list closes (Escape) | 45 ms | 49 ms | 0 | File it |
| light touch | list | the sidebar sheet over the list closes (Escape) | 350 ms | 355 ms | 0 | File it |
| light touch | list | the sidebar sheet over the list closes (Escape) | 450 ms | 454 ms | 1 | File it |
| light touch | list | the Search window over the list closes (Ctrl/Cmd K, then Escape) | 45 ms | 48 ms | 0 | File it |
| light touch | list | the Search window over the list closes (Ctrl/Cmd K, then Escape) | 350 ms | 353 ms | 0 | File it |
| light touch | list | the Search window over the list closes (Ctrl/Cmd K, then Escape) | 450 ms | 453 ms | 1 | File it |
| light touch | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | at once | 19 ms | 0 | Publish |
| light touch | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | 150 ms | 154 ms | 0 | Publish |
| light touch | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | 350 ms | 354 ms | 0 | Publish |
| light touch | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | 450 ms | 454 ms | 1 | Publish |
| light touch | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | at once | 21 ms | 0 | Publish |
| light touch | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | 150 ms | 155 ms | 0 | Publish |
| light touch | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | 350 ms | 353 ms | 0 | Publish |
| light touch | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | 450 ms | 455 ms | 1 | Publish |
| dark touch | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | at once | 18 ms | 0 | Publish |
| dark touch | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | 150 ms | 154 ms | 0 | Publish |
| dark touch | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | 350 ms | 354 ms | 0 | Publish |
| dark touch | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | 450 ms | 457 ms | 1 | Publish |
| dark touch | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | at once | 18 ms | 0 | Publish |
| dark touch | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | 150 ms | 154 ms | 0 | Publish |
| dark touch | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | 350 ms | 353 ms | 0 | Publish |
| dark touch | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | 450 ms | 453 ms | 1 | Publish |
| light mouse | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | at once | 31 ms | 0 | Publish |
| light mouse | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | 150 ms | 166 ms | 0 | Publish |
| light mouse | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | 350 ms | 366 ms | 0 | Publish |
| light mouse | list | a toast leaves on its own with Publish under its Dismiss (finding 2) | 450 ms | 464 ms | 1 | Publish |
| light mouse | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | at once | 29 ms | 0 | Publish |
| light mouse | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | 150 ms | 164 ms | 0 | Publish |
| light mouse | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | 350 ms | 362 ms | 0 | Publish |
| light mouse | sheet | a toast leaves on its own with Publish under its Dismiss (finding 2) | 450 ms | 466 ms | 1 | Publish |
| light touch | list | a second toast comes up over the first, then both leave, Publish under the Dismiss | at once | 19 ms | 0 | Publish |
| light touch | list | a second toast comes up over the first, then both leave, Publish under the Dismiss | 350 ms | 355 ms | 0 | Publish |
| light touch | list | a second toast comes up over the first, then both leave, Publish under the Dismiss | 450 ms | 455 ms | 1 | Publish |
| light touch | sheet | a second toast comes up over the first, then both leave, Publish under the Dismiss | at once | 18 ms | 0 | Publish |
| light touch | sheet | a second toast comes up over the first, then both leave, Publish under the Dismiss | 350 ms | 355 ms | 0 | Publish |
| light touch | sheet | a second toast comes up over the first, then both leave, Publish under the Dismiss | 450 ms | 454 ms | 1 | Publish |
| light touch | list | a double tap on a toast's Dismiss with Publish under it (the second tap timed from Publish showing) | at once | 17 ms | 0 | Publish |
| light touch | list | a double tap on a toast's Dismiss with Publish under it (the second tap timed from Publish showing) | 150 ms | 155 ms | 0 | Publish |
| light touch | list | a double tap on a toast's Dismiss with Publish under it (the second tap timed from Publish showing) | 350 ms | 355 ms | 0 | Publish |
| light touch | list | a double tap on a toast's Dismiss with Publish under it (the second tap timed from Publish showing) | 450 ms | 454 ms | 1 | Publish |
| light touch | sheet | a double tap on a toast's Dismiss with Publish under it (the second tap timed from Publish showing) | at once | 18 ms | 0 | Publish |
| light touch | sheet | a double tap on a toast's Dismiss with Publish under it (the second tap timed from Publish showing) | 150 ms | 155 ms | 0 | Publish |
| light touch | sheet | a double tap on a toast's Dismiss with Publish under it (the second tap timed from Publish showing) | 350 ms | 354 ms | 0 | Publish |
| light touch | sheet | a double tap on a toast's Dismiss with Publish under it (the second tap timed from Publish showing) | 450 ms | 454 ms | 1 | Publish |
