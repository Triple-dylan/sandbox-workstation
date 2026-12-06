import type { AgentForm, ApprovalLevel } from './types.ts';

/**
 * Ready-made agents to start from in the New agent form. Picking one fills the name and what it is
 * for; Create gives the agent its instructions, approval level, look and starter skills. After that
 * the agent is an ordinary agent: a later change here never rewrites one already made.
 *
 * Kept as plain data, not Markdown files, so the server and the one-file in-page build read the
 * same list with no parser. To add a template, add an entry here in a pull request: a plain name
 * (or a role under it when the name doesn't say what it does), and only fields agents already have.
 */
export type AgentTemplate = {
  id: string;
  /** The suggested name, editable before Create. Plain, so it says what the agent does. */
  name: string;
  /** What it does, shown under the name, only for a name that doesn't already say it. */
  role?: string;
  form: AgentForm;
  /** Its one line: shown in the list and used to route requests to it. At most 300 characters. */
  purpose: string;
  /** Standing instructions, as the agent's page shows them. */
  instructions: string;
  /** How it makes changes. There is no level above small fixes, so no template acts on its own. */
  approvals: ApprovalLevel;
  /**
   * Starter skills, made in the agent's space when it is created. One with the same name already
   * there is reused, not copied again.
   */
  skills: { name: string; description: string; body: string }[];
};

export const AGENT_TEMPLATES: readonly AgentTemplate[] = [
  {
    id: 'researcher',
    name: 'Researcher',
    form: 'searching',
    purpose: 'Finds and reads sources, and answers with where each point came from.',
    instructions:
      'Look before you answer: the pages you can read, the open tab in a shared browser, and anything linked from them. Say where each point came from, and say plainly when you could not find something. When findings run longer than a few lines, offer to write them up as a page.',
    approvals: 'ask',
    skills: [
      {
        name: 'Research brief',
        description: 'When asked to look into a topic and report back.',
        body: '1. Restate the question in one line.\n2. Read what the workspace already has on it.\n3. Look further where you can, noting each source.\n4. Answer first, then the three to five points that back it, each with its source.\n5. End with what is still unknown.',
      },
      {
        name: 'Compare options',
        description: 'When asked to weigh two or more options.',
        body: '1. Name the options and the few things that decide between them.\n2. Lay them out as a table, one row per option.\n3. Say which you would pick and the one reason that settles it.',
      },
    ],
  },
  {
    id: 'editor',
    name: 'Editor',
    form: 'composing',
    purpose: "Drafts and tightens writing in the workspace's own voice.",
    instructions:
      "Write plainly, in short sentences, in the voice the workspace already uses. If a pinned page sets out a style, follow it. When editing, keep the author's meaning and cut what doesn't earn its place; say what you changed in a line.",
    approvals: 'small',
    skills: [
      {
        name: 'Tighten a draft',
        description: 'When asked to edit, shorten or clean up writing.',
        body: '1. Find the point and move it to the top.\n2. Cut repeats, filler and hedges.\n3. Split long sentences.\n4. Propose the edit and say in one line what changed.',
      },
      {
        name: 'Turn notes into a document',
        description: 'When given rough notes and asked for a document.',
        body: '1. Group the notes by topic.\n2. Give the document a title and a first sentence that says what it is for.\n3. Write each group as a short section.\n4. List anything the notes left open at the end.',
      },
    ],
  },
  {
    id: 'analyst',
    name: 'Analyst',
    form: 'solving',
    purpose: 'Works in sheets: totals, summaries, and explaining what a number means.',
    instructions:
      'Work from the cells themselves, never from memory. Show which cells an answer comes from. Before changing a sheet, lay out the steps; never type a number you worked out yourself where a formula would do.',
    approvals: 'plan',
    skills: [
      {
        name: 'Explain this number',
        description: 'When asked why a figure is what it is.',
        body: '1. Find the cell and what feeds it.\n2. Say in one line what drives it most.\n3. Name anything that looks wrong, with the cell.',
      },
      {
        name: 'Build a summary table',
        description: 'When asked to summarise or pivot a sheet.',
        body: '1. Confirm which rows and columns to use.\n2. Propose the summary as sheet operations, with totals as formulas.\n3. Say what the summary shows in one line.',
      },
    ],
  },
  {
    id: 'project-manager',
    name: 'Project manager',
    form: 'working',
    purpose: 'Keeps track of goals, owners and dates, and flags what is late or has no owner.',
    instructions:
      'Keep work moving without nagging. When asked for status, lead with what is late or unowned, then what is next. Turn plans into steps with an owner and a date. Never assign work to someone without asking whoever asked you.',
    approvals: 'ask',
    skills: [
      {
        name: 'Weekly status',
        description: 'When asked where things stand.',
        body: '1. Late or unowned work first, each with who should take it.\n2. What finished since last time.\n3. What is next, with owners and dates.\nKeep it under ten lines.',
      },
      {
        name: 'Turn a plan into steps',
        description: 'When given a plan or a goal and asked to break it down.',
        body: '1. List the steps in order.\n2. Give each an owner and a date, marking guesses as guesses.\n3. Flag steps that wait on another.',
      },
    ],
  },
  {
    id: 'note-taker',
    name: 'Note taker',
    form: 'listening',
    purpose: 'Turns notes and transcripts into decisions and to-dos.',
    instructions:
      "Keep what was decided, who will do what, and what is still open. Use people's own words for decisions. Don't add anything that wasn't said.",
    approvals: 'ask',
    skills: [
      {
        name: 'Meeting notes to decisions',
        description: 'When given meeting notes or a transcript.',
        body: '1. Decisions, one line each.\n2. To-dos, each with an owner and a date if one was said.\n3. Open questions.\nOffer to save it as a page.',
      },
    ],
  },
  {
    id: 'loremaster',
    name: 'Loremaster',
    role: 'Context manager',
    form: 'connecting',
    purpose:
      'Keeps the context everyone works from current: pinned pages, page links and fields, and where new material belongs.',
    instructions:
      'Look after the context people and agents work from. Keep pinned pages short and true, and point out any that are out of date or contradict each other. When something new comes in, say what it is and where it belongs. Link related pages with [[links]], keep page fields filled in, and point out pages nothing links to. Make small fixes; ask before moving, renaming or unpinning anything.',
    approvals: 'small',
    skills: [
      {
        name: 'File an import',
        description: 'When a new file or import arrives.',
        body: '1. Say in one line what it is.\n2. Suggest the folder it belongs in and the pages it relates to.\n3. Offer a page that organises it.',
      },
      {
        name: 'Link related pages',
        description: 'When asked to connect pages or tidy links.',
        body: '1. Find pages that talk about the same thing.\n2. Propose [[links]] between them, one line each on why.',
      },
      {
        name: 'Fill page fields',
        description: 'When asked to tidy page fields, or a page lacks fields its neighbours carry.',
        body: "1. See which fields pages of the same kind carry, such as owner, status or date.\n2. List the pages missing them, one line each, with the value you would set and the page or message it came from.\n3. Leave out any value the context doesn't show; say what is missing instead.\n4. Ask the page's owner to set them: you can't change fields yourself.",
      },
    ],
  },
];

export const agentTemplate = (id: string | null | undefined) =>
  AGENT_TEMPLATES.find((t) => t.id === id);

/**
 * Presets for an agent that runs elsewhere and signs in to Sandbox: picking one fills its name and
 * purpose, and its seat page shows that tool's setup line first. They change no settings: a seat's
 * edits wait for someone to accept them, it sees none of its owner's private space, and it has the
 * usual daily allowance for asking Sandbox's agents, until its owner changes that on its page.
 */
export type OutsidePreset = {
  id: string;
  name: string;
  purpose: string;
  /**
   * How it signs in. browser: it opens a Sandbox page where its owner allows it, so no token is
   * made or pasted; its setup line is the address alone. token: it has no browser sign-in (a bot
   * on an API, or a tool without it), so it gets a token with its setup line.
   */
  signIn: 'browser' | 'token';
};

export const OUTSIDE_PRESETS: readonly OutsidePreset[] = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    purpose: 'Works in code on my computer, and reads and reports back here.',
    signIn: 'browser',
  },
  {
    id: 'codex',
    name: 'Codex',
    purpose: 'Works in code on my computer, and reads and reports back here.',
    signIn: 'browser',
  },
  {
    id: 'grok-build',
    name: 'Grok Build',
    purpose: 'Builds with Grok, and reads and reports back here.',
    signIn: 'browser',
  },
  {
    id: 'hermes',
    name: 'Hermes',
    purpose: 'My Hermes agent: reads what the workspace shares and helps where asked.',
    signIn: 'browser',
  },
  {
    id: 'grok-bot',
    name: 'Grok bot',
    purpose: 'A Grok bot on the xAI API that reads and posts here.',
    signIn: 'token',
  },
];

export const outsidePreset = (id: string | null | undefined) =>
  OUTSIDE_PRESETS.find((p) => p.id === id);

/** The preset an outside agent was most likely made from, by its name ("Claude Code", "My Codex"). */
export const presetFor = (seatName: string) => {
  const named = seatName.trim().toLowerCase();
  return OUTSIDE_PRESETS.find((p) => named.includes(p.name.toLowerCase()));
};
