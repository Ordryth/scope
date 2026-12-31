export const siteOrigin = process.env.NEXT_PUBLIC_SITE_URL;

export const publicPages = {
  '/setup/mcp': {
    title: 'Connect Claude and ChatGPT to SCOPE',
    description: 'Set up SCOPE GPU tools in Claude Desktop and connect your browser assistant to your workspace.',
  },
  '/': {
    title: 'SCOPE | Open-source GPU orchestration',
    description: 'Compare cloud GPU prices and run containerized jobs in your own cloud account. Use the SCOPE dashboard, CLI, or API to track execution, output, and cost.',
  },
  '/gpus': {
    title: 'Cloud GPU marketplace | SCOPE',
    description: 'Compare GPU models, memory, and regional on-demand and spot prices across AWS, Google Cloud, Azure, CoreWeave, and Lambda.',
  },
  '/pricing': {
    title: 'GPU pricing and job cost calculator | SCOPE',
    description: 'SCOPE is free. Estimate GPU costs in your own cloud account by comparing regional spot and on-demand rates for your workload.',
  },
  '/setup/cloud': {
    title: 'GPU runner setup guides for five cloud providers | SCOPE',
    description: 'Connect an AWS, Google Cloud, Azure, CoreWeave, or Lambda GPU account. Download the runner, configure permissions, and troubleshoot your first job.',
  },
  '/setup/cli': {
    title: 'Install the SCOPE CLI on Windows, macOS, and Linux | SCOPE',
    description: 'Install the SCOPE command-line tool, compare cloud GPU prices, and connect your workspace to run container jobs from your laptop.',
  },
} as const;

export function isPublicPage(route: string): route is keyof typeof publicPages {
  return Object.hasOwn(publicPages, route);
}
