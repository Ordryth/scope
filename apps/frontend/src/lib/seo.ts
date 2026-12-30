export const siteOrigin = process.env.NEXT_PUBLIC_SITE_URL;

export const publicPages = {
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
    description: 'Estimate GPU compute costs by model and runtime. Compare regional spot and on-demand quotes and inspect SCOPE’s per-second billing rates.',
  },
} as const;

export function isPublicPage(route: string): route is keyof typeof publicPages {
  return Object.hasOwn(publicPages, route);
}
