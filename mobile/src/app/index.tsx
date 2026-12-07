import { Redirect } from 'expo-router';
import { useSession } from '../lib/session';
import { Loading } from '../components/ui';

export default function Start() {
  const { ready, me } = useSession();
  if (!ready) return <Loading />;
  return <Redirect href={me ? '/(app)' : '/login'} />;
}
