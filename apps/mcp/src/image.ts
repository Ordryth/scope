const digest = /^sha256:[a-f0-9]{64}$/;
const manifestTypes = [
  'application/vnd.oci.image.index.v1+json','application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json','application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/** Resolve public Docker Hub tags before checking runner approval against an immutable reference. */
export async function pinImage(image:string) {
  if (/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(image)) return image;
  const match = /^(?:docker\.io\/)?([a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*)(?::([\w][\w.-]{0,127}))?$/.exec(image);
  if (!match || (match[1]!.includes('/') && match[1]!.split('/')[0]!.includes('.')))
    throw Error('Provide the approved immutable image digest for this registry.');
  const repo = match[1]!.includes('/') ? match[1]! : 'library/'+match[1];
  const tokenUrl = new URL('https://auth.docker.io/token');
  tokenUrl.search = new URLSearchParams({service:'registry.docker.io',scope:'repository:'+repo+':pull'}).toString();
  const auth = await fetch(tokenUrl,{redirect:'error',signal:AbortSignal.timeout(10000)});
  if (!auth.ok) throw Error('Could not resolve this Docker Hub image. Supply its approved immutable digest.');
  const token = (await auth.json() as {token?:string}).token;
  if (!token) throw Error('Docker Hub did not issue a registry token.');
  const manifest = await fetch('https://registry-1.docker.io/v2/'+repo+'/manifests/'+(match[2] ?? 'latest'),{
    method:'HEAD',redirect:'error',signal:AbortSignal.timeout(10000),headers:{accept:manifestTypes,authorization:'Bearer '+token},
  });
  const hash = manifest.headers.get('docker-content-digest');
  if (!manifest.ok || !hash || !digest.test(hash)) throw Error('Docker Hub could not resolve this tag. Supply the approved digest for the model.');
  return (image.startsWith('docker.io/') ? 'docker.io/' : '') + match[1]+'@'+hash;
}
