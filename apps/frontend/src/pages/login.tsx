import Redirect from '../components/redirect';
import { passwordAuth } from '../lib/api';

export default function SignedInLoginPage() {
  return <Redirect href={passwordAuth ? '/runpod' : '/overview'} />;
}
