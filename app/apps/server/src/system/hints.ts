/**
 * Plain-words help for a problem: what it means for people, and the likely
 * fix. Matched on area + message shape; the first rule that fits wins. Pure,
 * and deliberately short: an unknown problem gets no hint rather than a guess.
 */

export interface ProblemHint {
  /** A short name for the problem, shown as its title. */
  title: string;
  /** What people notice. */
  means: string;
  /** What an operator should check. */
  fix: string;
}

interface Rule {
  test: (area: string, message: string, code: string | null) => boolean;
  hint: ProblemHint;
}

const has = (re: RegExp) => (_a: string, m: string, c: string | null) => re.test(m) || (c !== null && re.test(c));

const RULES: Rule[] = [
  {
    test: (a, m) => a === "crash" && /memory|heap/i.test(m),
    hint: {
      title: "Server ran out of memory",
      means: "People were disconnected and had to wait for the server to restart.",
      fix: "Give the server more memory, or raise --max-old-space-size in NODE_OPTIONS to match it.",
    },
  },
  {
    test: (a) => a === "crash",
    hint: {
      title: "Server stopped unexpectedly",
      means: "People were disconnected until the server came back.",
      fix: "Check the host's logs around that time for an out-of-memory kill or a restart.",
    },
  },
  {
    test: (a, m, c) => a === "email" && (/timed? ?out|ETIMEDOUT|ECONNREFUSED|ENOTFOUND/i.test(m) || /ETIMEDOUT|ECONNREFUSED|ENOTFOUND/.test(c ?? "")),
    hint: {
      title: "Couldn't reach the mail server",
      means: "Invitations and password resets aren't arriving.",
      fix: "Check the host and port in SMTP_URL and that the server can reach it.",
    },
  },
  {
    test: (a, m) => a === "email" && /auth|535|credential|login/i.test(m),
    hint: {
      title: "Mail server refused the sign-in",
      means: "Invitations and password resets aren't arriving.",
      fix: "Check the username and password in SMTP_URL, or the RESEND_API_KEY.",
    },
  },
  {
    test: (a) => a === "email",
    hint: {
      title: "Couldn't send email",
      means: "Some invitations or password resets didn't arrive.",
      fix: "Check SMTP_URL or RESEND_API_KEY, then send the invitation again.",
    },
  },
  {
    test: has(/ECONNREFUSED|too many clients|connection terminated|database system is/i),
    hint: {
      title: "Couldn't reach the database",
      means: "Pages may not load or save until the database answers again.",
      fix: "Check that Postgres is running and DATABASE_URL points at it; raise max_connections if it says too many clients.",
    },
  },
  {
    test: (_a, m) => /too large|over \d+ ?MB|MAX_NOTE_MB|payload/i.test(m),
    hint: {
      title: "A page was too large to save",
      means: "One person's latest changes to a very large page didn't save.",
      fix: "Usually a pasted file or a runaway page. MAX_NOTE_MB sets the limit (default 10).",
    },
  },
  {
    test: (a) => a === "scim",
    hint: {
      title: "Directory sync failed",
      means: "People or teams from your identity provider may be out of date in Noam.",
      fix: "Check the SCIM token in your identity provider and its provisioning log.",
    },
  },
  {
    test: (a) => a === "sources",
    hint: {
      title: "An import from a source failed",
      means: "Some pages from a connected source are out of date.",
      fix: "Open the source in Settings and run it again; check its address and credentials.",
    },
  },
  {
    test: (a) => a === "ask",
    hint: {
      title: "Ask couldn't reach the AI model",
      means: "Questions to Ask got an error instead of an answer.",
      fix: "Check ASK_ANTHROPIC_API_KEY and that the model is on the egress allowlist.",
    },
  },
  {
    test: (a) => a === "freshness",
    hint: {
      title: "Page review checks failed",
      means: "Some pages may not show as due for review on time.",
      fix: "Usually a database hiccup; it retries on the next run.",
    },
  },
  {
    test: (a) => a === "billing",
    hint: {
      title: "Billing provider error",
      means: "A plan change or invoice may not have gone through.",
      fix: "Check the billing provider's dashboard and POLAR_ACCESS_TOKEN.",
    },
  },
  {
    test: (a) => a === "config",
    hint: {
      title: "Server setting needs attention",
      means: "The server runs, but one of its settings is not safe or not complete.",
      fix: "Read the message and fix that environment variable, then restart.",
    },
  },
];

export function hintFor(area: string, message: string, code: string | null): ProblemHint | null {
  for (const r of RULES) if (r.test(area, message, code)) return r.hint;
  return null;
}

/** Where a problem happened, in plain words. */
export function areaLabel(area: string): string {
  const LABELS: Record<string, string> = {
    crash: "Server",
    server: "Server",
    email: "Email",
    scim: "Directory sync",
    sources: "Sources",
    ask: "Ask",
    freshness: "Page reviews",
    billing: "Billing",
    config: "Settings",
    search: "Search",
    automations: "Automations",
    "vault-channel": "Sync",
    sync: "Sync",
    "mcp-audit": "Agents",
    mcp: "Agents",
    sso: "Sign-in",
    auth: "Sign-in",
  };
  return LABELS[area] ?? area.charAt(0).toUpperCase() + area.slice(1).replace(/-/g, " ");
}
