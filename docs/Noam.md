# Noam documentation

Noam keeps local notes in plain Markdown. Connect to a server you run for shared spaces, live editing, page review, and workspace AI.

| If you want to… | Open |
| --- | --- |
| Install Noam on an Apple Silicon Mac | [Mac installation](../README.md#install) |
| Use a team space, verify a page, or ask a question | [User guide](USER-GUIDE.md) |
| Connect an AI tool and review its access | [AI options](USER-GUIDE.md#choose-which-ai-connects) and [agent tokens](AGENT-TOKENS.md) |
| Run a production server | [Production checklist](PRODUCTION-CHECKLIST.md) and [deployment options](DEPLOY.md) |
| Configure services and limits | [Server settings](SERVER-SETTINGS.md) |
| Review security before rollout | [Security review](SECURITY-REVIEW.md) and [transport and storage controls](SECURITY.md) |
| Report a vulnerability privately | [Security policy](../SECURITY.md) |

The [public Mac release](https://github.com/jwm-axoni/noam-releases/releases/latest) and the server source ship separately. Check both versions before relying on a connected feature.

## Work with notes

- [Tasks](TASKS.md) covers checkboxes, queries, and repeat dates.
- [Boards](BOARDS.md) explains the classic one-note Kanban format.
- [Workflows](WORKFLOWS.md) and [workflow packages](WORKFLOW-PACKAGES.md) cover templates, import, and QuickAdd compatibility.
- [Current app baseline](CURRENT-APP-BASELINE.md) and [build status](STATUS.md) contain engineering notes and the historical build record.

## Architecture and contributor reference

- [Architecture overview](specs/00-architecture-overview.md), [desktop app](specs/01-desktop-app.md), and [data storage](specs/02-database-architecture.md).
- [Live sync](specs/03-sync-engine.md), [team permissions](specs/04-team-collaboration.md), and [workspace replication](specs/05-vault-sync-engine.md).
- [Portable note model](specs/06-note-knowledge-contract.md), [participants and presence](specs/07-participants-and-presence.md), and [architecture decisions](adr/).
- [Release process](RELEASE.md), [interaction design](INTERACTIONS.md), [design record](design/), and [contributing](../CONTRIBUTING.md).

Specifications describe design intent. Use source, release notes, and staging results to confirm what a particular build does.
