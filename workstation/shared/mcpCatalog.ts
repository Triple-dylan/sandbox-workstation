/**
 * MCP servers Sandbox lists by name, each checked by hand on 2026-12-03: its address answers MCP,
 * and its sign-in is what `auth` says. `oauth` means Sandbox can sign in by itself (the server's
 * sign-in lets new apps register), so adding it is one click and a sign-in on the service's own
 * page. `key` means the service hands out a token you paste once. `none` needs nothing.
 *
 * `access` says what a workspace's agents can reach through it, in the words a person would use.
 * Anything not listed here can still be found through the public MCP Registry, or added by address.
 */

export type McpAuth = 'oauth' | 'key' | 'none';
export type McpCategory =
  | 'Work tracking'
  | 'Docs and knowledge'
  | 'Code and data'
  | 'Design'
  | 'Customers and payments'
  | 'Files'
  | 'Search and research';

export const MCP_CATEGORIES: McpCategory[] = [
  'Work tracking',
  'Docs and knowledge',
  'Code and data',
  'Design',
  'Customers and payments',
  'Files',
  'Search and research',
];

export type McpCatalogEntry = {
  id: string;
  name: string;
  category: McpCategory;
  url: string;
  says: string;
  access: string;
  auth: McpAuth;
  /** For `key`: what the field asks for, and where to get one. */
  key?: { label: string; where: string };
  site: string;
};

export const MCP_CATALOG: McpCatalogEntry[] = [
  {
    id: 'linear',
    name: 'Linear',
    category: 'Work tracking',
    url: 'https://mcp.linear.app/mcp',
    says: 'Find, create and update issues, projects and comments.',
    access: 'Reads and changes issues, projects and comments your Linear account can see.',
    auth: 'oauth',
    site: 'https://linear.app',
  },
  {
    id: 'atlassian',
    name: 'Jira and Confluence',
    category: 'Work tracking',
    url: 'https://mcp.atlassian.com/v1/mcp',
    says: 'Search and update Jira issues and Confluence pages.',
    access: 'Reads and changes Jira issues and Confluence pages your Atlassian account can see.',
    auth: 'oauth',
    site: 'https://www.atlassian.com',
  },
  {
    id: 'monday',
    name: 'monday.com',
    category: 'Work tracking',
    url: 'https://mcp.monday.com/mcp',
    says: 'Read and update boards, items and updates.',
    access: 'Reads and changes boards and items your monday.com account can see.',
    auth: 'oauth',
    site: 'https://monday.com',
  },
  {
    id: 'clickup',
    name: 'ClickUp',
    category: 'Work tracking',
    url: 'https://mcp.clickup.com/mcp',
    says: 'Find and update tasks, lists and docs.',
    access: 'Reads and changes tasks, lists and docs your ClickUp account can see.',
    auth: 'oauth',
    site: 'https://clickup.com',
  },
  {
    id: 'notion',
    name: 'Notion',
    category: 'Docs and knowledge',
    url: 'https://mcp.notion.com/mcp',
    says: 'Search, read and write Notion pages and databases.',
    access: 'Reads and changes the Notion pages you choose when you sign in.',
    auth: 'oauth',
    site: 'https://www.notion.so',
  },
  {
    id: 'granola',
    name: 'Granola',
    category: 'Docs and knowledge',
    url: 'https://mcp.granola.ai/mcp',
    says: 'Meeting notes and transcripts from Granola.',
    access: 'Reads your Granola meeting notes.',
    auth: 'oauth',
    site: 'https://www.granola.ai',
  },
  {
    id: 'deepwiki',
    name: 'DeepWiki',
    category: 'Docs and knowledge',
    url: 'https://mcp.deepwiki.com/mcp',
    says: 'Ask questions about any public GitHub repository.',
    access: 'Reads public repositories only. No account.',
    auth: 'none',
    site: 'https://deepwiki.com',
  },
  {
    id: 'context7',
    name: 'Context7',
    category: 'Docs and knowledge',
    url: 'https://mcp.context7.com/mcp',
    says: 'Current documentation for libraries and frameworks.',
    access: 'Reads public documentation only. No account.',
    auth: 'none',
    site: 'https://context7.com',
  },
  {
    id: 'cloudflare-docs',
    name: 'Cloudflare Docs',
    category: 'Docs and knowledge',
    url: 'https://docs.mcp.cloudflare.com/mcp',
    says: "Search Cloudflare's documentation.",
    access: 'Reads public documentation only. No account.',
    auth: 'none',
    site: 'https://developers.cloudflare.com',
  },
  {
    id: 'github',
    name: 'GitHub',
    category: 'Code and data',
    url: 'https://api.githubcopilot.com/mcp/',
    says: 'Repositories, issues, pull requests and code search.',
    access: 'Whatever the token you paste allows. A fine-grained, read-only token is safest.',
    auth: 'key',
    key: {
      label: 'GitHub personal access token',
      where: 'https://github.com/settings/personal-access-tokens/new',
    },
    site: 'https://github.com',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    category: 'Code and data',
    url: 'https://mcp.sentry.dev/mcp',
    says: 'Look into errors, issues and releases.',
    access: 'Reads and updates issues in the Sentry organisations your account can see.',
    auth: 'oauth',
    site: 'https://sentry.io',
  },
  {
    id: 'vercel',
    name: 'Vercel',
    category: 'Code and data',
    url: 'https://mcp.vercel.com',
    says: 'Projects, deployments and their logs.',
    access: 'Reads and manages projects and deployments on your Vercel teams.',
    auth: 'oauth',
    site: 'https://vercel.com',
  },
  {
    id: 'supabase',
    name: 'Supabase',
    category: 'Code and data',
    url: 'https://mcp.supabase.com/mcp',
    says: 'Query and manage Supabase projects and databases.',
    access: 'Reads and changes projects and databases in your Supabase organisations.',
    auth: 'oauth',
    site: 'https://supabase.com',
  },
  {
    id: 'neon',
    name: 'Neon',
    category: 'Code and data',
    url: 'https://mcp.neon.tech/mcp',
    says: 'Manage Neon Postgres projects, branches and queries.',
    access: 'Reads and changes projects and databases on your Neon account.',
    auth: 'oauth',
    site: 'https://neon.tech',
  },
  {
    id: 'posthog',
    name: 'PostHog',
    category: 'Code and data',
    url: 'https://mcp.posthog.com/mcp',
    says: 'Product analytics, feature flags and experiments.',
    access: 'Reads and changes analytics, flags and dashboards in your PostHog projects.',
    auth: 'oauth',
    site: 'https://posthog.com',
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    category: 'Code and data',
    url: 'https://huggingface.co/mcp',
    says: 'Search models, datasets, Spaces and papers.',
    access: 'Reads public Hub listings only. No account.',
    auth: 'none',
    site: 'https://huggingface.co',
  },
  {
    id: 'figma',
    name: 'Figma',
    category: 'Design',
    url: 'https://mcp.figma.com/mcp',
    says: 'Read designs, components and variables from Figma files.',
    access: 'Reads the Figma files your account can open.',
    auth: 'oauth',
    site: 'https://www.figma.com',
  },
  {
    id: 'canva',
    name: 'Canva',
    category: 'Design',
    url: 'https://mcp.canva.com/mcp',
    says: 'Find, make and export Canva designs.',
    access: 'Reads and changes designs, folders and brand kits on your Canva account.',
    auth: 'oauth',
    site: 'https://www.canva.com',
  },
  {
    id: 'webflow',
    name: 'Webflow',
    category: 'Design',
    url: 'https://mcp.webflow.com/mcp',
    says: 'Sites, pages and CMS collections in Webflow.',
    access: 'Reads and changes the Webflow sites you allow when you sign in.',
    auth: 'oauth',
    site: 'https://webflow.com',
  },
  {
    id: 'intercom',
    name: 'Intercom',
    category: 'Customers and payments',
    url: 'https://mcp.intercom.com/mcp',
    says: 'Search conversations, contacts and help articles.',
    access: 'Reads conversations and contacts in your Intercom workspace.',
    auth: 'oauth',
    site: 'https://www.intercom.com',
  },
  {
    id: 'stripe',
    name: 'Stripe',
    category: 'Customers and payments',
    url: 'https://mcp.stripe.com',
    says: 'Customers, payments, invoices and subscriptions.',
    access: 'Reads and changes data in the Stripe account you sign in to. It can move money.',
    auth: 'oauth',
    site: 'https://stripe.com',
  },
  {
    id: 'paypal',
    name: 'PayPal',
    category: 'Customers and payments',
    url: 'https://mcp.paypal.com/mcp',
    says: 'Invoices, orders, disputes and transactions.',
    access: 'Reads and changes data in the PayPal business account you sign in to.',
    auth: 'oauth',
    site: 'https://www.paypal.com',
  },
  {
    id: 'square',
    name: 'Square',
    category: 'Customers and payments',
    url: 'https://mcp.squareup.com/mcp',
    says: 'Orders, catalogue, customers and payments.',
    access: 'Reads and changes data in the Square account you sign in to.',
    auth: 'oauth',
    site: 'https://squareup.com',
  },
  {
    id: 'dropbox',
    name: 'Dropbox',
    category: 'Files',
    url: 'https://mcp.dropbox.com/mcp',
    says: 'Find and read files and folders in Dropbox.',
    access: 'Reads and changes files and sharing on your Dropbox account.',
    auth: 'oauth',
    site: 'https://www.dropbox.com',
  },
  {
    id: 'airtable',
    name: 'Airtable',
    category: 'Files',
    url: 'https://mcp.airtable.com/mcp',
    says: 'Read and update bases, tables and records.',
    access: 'Reads and changes records and tables in the bases you allow.',
    auth: 'oauth',
    site: 'https://airtable.com',
  },
  {
    id: 'exa',
    name: 'Exa',
    category: 'Search and research',
    url: 'https://mcp.exa.ai/mcp',
    says: 'Search the web and read pages.',
    access: 'Searches the public web. No account.',
    auth: 'none',
    site: 'https://exa.ai',
  },
];

export const catalogEntry = (id: string | null | undefined) =>
  MCP_CATALOG.find((e) => e.id === id) ?? null;
