export const brand = {
  name: 'SCOPE',
  logo: '/scope-wordmark.png',
  accent: '#202020',
  hostedUrl: 'https://scope.imagica.co.in',
  links: [
    { label: 'Documentation', url: 'https://github.com/Ordryth-Org/SCOPE#readme' },
    { label: 'GitHub', url: 'https://github.com/Ordryth-Org/SCOPE' },
  ],
  billingUrl: process.env.NEXT_PUBLIC_BILLING_URL as string | undefined,
};
