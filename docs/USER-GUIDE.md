# Use Noam

Noam has two modes. Open a Markdown folder for a private workspace on your Mac. Connect to a Noam server for team spaces, live editing, a shared knowledge base, and workspace AI.

This guide describes the connected workspace in the current source. The [signed Apple Silicon installer](https://github.com/jwm-axoni/noam-releases/releases/latest) ships separately from the server. Noam 0.1.73 opens the classic local workspace when you're not signed in to a server. Check your desktop and server versions if an option below is missing. For installation, see the [README](../README.md#install) and [deployment guide](DEPLOY.md).

## Find the page your team uses

1. Open **Home** for **Featured pages**, **News**, and **Recent changes**. Use **Verified** to narrow the changes feed to reviewed content, or **My teams** for changes from your teams when that filter is available.
2. Open your team’s space from the sidebar. Its home can show the **Knowledge base**, **Projects**, **Meetings**, **Working pages**, and **What changed this week**. What you see depends on what's in the space and what you're allowed to read.
3. For a policy or procedure, open the knowledge base and look for the **Verified** version. A draft in review isn't the published policy.

Workspace owners and admins use **Edit home** to curate featured pages and news. Featuring a page doesn't give readers new access to it. See the [Home walkthrough](design/home-featured/README.md) and [knowledge-base walkthrough](design/kb-page/README.md).

## Draft, review, and publish a page

1. Create or open a page in the knowledge base. Use a section for the subject it covers. Sections are folders directly inside the knowledge base; pages at the root belong to **General**.
2. When the draft is ready, select **Submit for review**.
3. If you're a reviewer, open **Inbox → To approve**. Check the draft and use **Verify and publish** or **Send back**. **To sort** is for pages that still need a type, not pages awaiting approval.

To set up review, open **Space settings → Knowledge base**. Set the default **Reviewers**. Use **Reviewers by section → Change** to assign a different group or person to a section; sections without their own list use the defaults. **Also tell when pages need a check** puts those pages in the selected people’s Inbox without granting publish permission. It does not send email. Select **Save** to apply these settings. When a page moves to another section, the destination section's rules apply.

A team's lead and stewards administer its team space. People who can manage that space can open **Space settings → Admins → + Add an admin** to add another space admin. Workspace owners and admins still manage any space; adding a space admin doesn’t make them a workspace admin or add them to a reviewer list. Renaming a verified page sends it back to review by default. A space admin can change this under **Space settings → Verified pages → When someone renames a verified page**.

See [reviewers and admins](design/space-admins/README.md), [the Inbox](design/inbox/README.md), and [rename review](design/rename-review/README.md).

## See the same pages in another view

Select **List**, **Table**, or **Board** where those views are available. Changing views doesn't create copies; the entries are the same pages. In a list's **View** menu, use **Group by**, **Sort by**, or **Show on each row**. On a saved filter, use **Edit filter…** if you can change it.

To collect pages of the same type in one place, open the sidebar's **+** and select **Database**. The database page shows pages of the selected type. Its rows are pages with their own access rules, not records stored only in that view. See [databases](design/database/README.md) and [filters](design/filters/README.md).

## Link policies, projects, and decisions

Use a regular link for a reference in the text. Use a named relationship when the connection has meaning, such as **Belongs to** or **Related to**. Open **Properties** in the right rail and select **+ Add relationship**. Add the target page to the relationship. **Linked from** shows incoming links; **Show related pages** in a page row's context menu opens the same panel.

Relationships are page properties saved in Markdown. A relationship links to an existing page; it doesn't give the reader access to the linked page. See [relationships](design/relationships/README.md).

## Ask a question or suggest an edit

- Use **Ask** on **Home** to find an answer across the workspace, such as “How do I expense a trip?” Company Ask uses pages you can read, prefers approved text when it has it, and links its sources. Check the source, especially when it isn't approved.
- On an open page, use Peekaboo’s **Ask about this page** button. Ask for a summary, or ask it to suggest an edit. Review an edit before applying it; an AI suggestion doesn't publish the page.
- To change Peekaboo’s name, color, accessory, or writing style, open **Your settings → Your helper**. This changes your helper, not the underlying model or its permissions.

See [Home Ask](design/home-ask/README.md), [Ask on a page](design/ask-b/README.md), and [Your helper](design/ask-helper/README.md).

## Choose which AI connects

| What you want | Where to set it up |
| --- | --- |
| **Company Ask for Home and pages** | An admin configures Anthropic under **Workspace settings → Connections**, or sets `ASK_ANTHROPIC_API_KEY` on the server. Running the Noam server yourself does not host the AI model; company Ask sends selected context to Anthropic. |
| **Use your own Claude Code or Codex for page Ask** | In a connected Mac build that supports it, install and sign in to the CLI first. Open **Your settings → Connections → Ask on this Mac** and choose the tool. A workspace can require company AI instead. Home Ask and page read-history questions still use the company route. The CLI runs on the Mac, but inference isn't necessarily offline. |
| **Connect an outside AI tool through MCP** | Use **Your settings → Connections** for a personal connection that acts as you. For a company agent, an admin uses **Workspace settings → Service identities** to give it its own scoped identity. Requiring company AI disables personal MCP and personal Mac Ask, not scoped company agents. |

A tool working directly with a local Markdown folder is separate from a connected MCP client. Limit its filesystem access on the Mac; the Noam server does not govern that local access. For setup and scopes, see [Connections](design/connections/README.md) and [agent tokens](AGENT-TOKENS.md).
