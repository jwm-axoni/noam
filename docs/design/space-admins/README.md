# Space admins and reviewers by section

A team's space can be run by more than the workspace admins. The team's lead and its stewards are its
admins from day one, and they can add more. Inside the space's knowledge base, each section (a folder
right under the knowledge base) can send its pages to its own reviewers, and an "Also tell" list sees
pages that need a check without being able to publish them.

The owner picked **Option A, one knowledge base whose sections each have their own reviewers**, set in
a table on Space settings › Knowledge base, plus the **Admins tab** shared by all three options. The
alternatives were a separate team per section (B) and reviewers set on each section card of the
knowledge base's front page (C).

| Picked mockup | What it shows |
|---|---|
| [option-A.png](option-A.png) | Option A, frame 1: Space settings › Knowledge base with Reviewers by section and Also tell |
| [shared-admins-tab.png](shared-admins-tab.png) | The frame shared by all three options: Space settings › Admins |

## Built screenshots that match it

Saved by `app/apps/desktop/scripts/web-e2e-space-admins.mjs` from the real built app (demo seed). The
sections table uses the company knowledge base (HR, Finance, IT & Security) as the owner. The Admins tab
uses the People department's space as its steward.

| Built screenshot | Matches |
|---|---|
| [built-kb-sections-1440-light.png](built-kb-sections-1440-light.png) | Option A, frame 1: Reviewers, Reviewers by section, Also tell |
| [built-kb-sections-390-dark.png](built-kb-sections-390-dark.png) | The same at 390 px, dark |
| [built-space-admins-1440-light.png](built-space-admins-1440-light.png) | Shared frame: Space settings › Admins |
| [built-space-admins-add-1440-light.png](built-space-admins-add-1440-light.png) | "+ Add an admin" open on a search |
| [built-space-admins-390-dark.png](built-space-admins-390-dark.png) | The Admins tab at 390 px, dark |

## Parity list

| Mockup element | Status |
|---|---|
| Breadcrumb "<space> / Space settings", heading "<space> settings" | Built (existing) |
| Tabs Knowledge base / Verified pages / Admins | Built. Admins shows only for a team's space whose settings the person may change. The company's space is run by workspace owners and admins, so it has no Admins tab. |
| Reviewers row: "Publish and re-check pages in any section that has none of its own." | Built, same words, once the knowledge base has more than one section. A knowledge base with only General keeps the old wording. |
| Reviewers by section: heading, hint, Section / Pages / Reviewers table, Change | Built. Change opens the same people-and-groups search as Reviewers. While a row is open its chips can be removed, and Done closes it. |
| A section with none of its own: "Uses the reviewers above (<names>)" | Built. The names are the team's leads by default, or "workspace owners and admins". |
| General as the last row | Built. General is the pages right under the knowledge base. |
| "Also tell when pages need a check" with chips and + Add | Built. The hint says "They see it in their Inbox. They can't publish." It does not mention email (see below). |
| "Who can write drafts · Re-check pages every · Advanced — unchanged" | Unchanged rows, as drawn |
| One Save | The existing Save, which now also sends the section lists and Also tell |
| Admins: Person / Why they're an admin, "Team lead from the company directory", "Can't be removed here" | Built. A steward reads "Steward · set in Settings › Groups". |
| An added admin: "Added by <who> · <day>", Remove | Built. Remove asks first inline (Keep / Remove). |
| "+ Add an admin" | Built. It searches the workspace's people by name or email. |
| Workspace admins: "<name> and N others. They can always change any space." | Built, same words |

## Known differences

- The mockup's "Also tell" hint says "in their Inbox and by email". Noam sends no review emails yet, so
  the built hint leaves email out. Email is a follow-up.
- Under each person, the mockup shows a job title ("Head of …"). Noam doesn't store job titles, so the
  built row shows the person's email.
- The mockup puts a "new" pill on the Admins tab. It isn't built.
- The mockup's tabs and links are blue. The built ones use the app's existing ink tabs and link colour.
- A section the person can't see isn't listed. Its stored reviewers are kept on save.
- The knowledge base's own reviewers still edit drafts in a section that has its own list, but only that
  section's reviewers (and owners/admins) approve there.
