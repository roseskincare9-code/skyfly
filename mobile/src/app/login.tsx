// Sign-in with the Skyfly account (the same email and password as the website). Registration, password reset
// and email confirmation happen on the website, opened in the phone's secure browser.
import { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { router } from 'expo-router';
import * as WebBrowser from 'expo-web-browser';
import { useSession, API_BASE, LOCKED_BUSINESS } from '../lib/session';
import { Button, Card, ErrorText, Muted, colors } from '../components/ui';
import { ApiError } from '../lib/api';

export default function Login() {
  const { signIn } = useSession();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    setBusy(true); setError(null);
    try { await signIn(email, password); router.replace('/(app)'); }
    catch (e) { setError(e instanceof ApiError ? e.message : 'Could not reach Skyfly. Check your connection and try again.'); }
    finally { setBusy(false); }
  };
  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: colors.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={s.wrap} keyboardShouldPersistTaps="handled">
        <Text style={s.brand}>Skyfly</Text>
        <Muted>Your business, its AI team and its orders, in your pocket.</Muted>
        <Card style={{ marginTop: 20 }}>
          <Text style={s.label}>Email</Text>
          <TextInput style={s.input} value={email} onChangeText={setEmail} autoCapitalize="none" autoComplete="email" keyboardType="email-address" textContentType="username" accessibilityLabel="Email" />
          <Text style={s.label}>Password</Text>
          <TextInput style={s.input} value={password} onChangeText={setPassword} secureTextEntry autoComplete="current-password" textContentType="password" accessibilityLabel="Password" onSubmitEditing={submit} />
          <ErrorText>{error}</ErrorText>
          <Button title="Sign in" onPress={submit} busy={busy} disabled={!email || !password} />
          <View style={{ marginTop: 12 }}>
            <Button kind="secondary" title="Forgot your password?" onPress={() => WebBrowser.openBrowserAsync(`${API_BASE}/forgot-password`)} />
            {!LOCKED_BUSINESS && <Button kind="secondary" title="Create a Skyfly account" onPress={() => WebBrowser.openBrowserAsync(`${API_BASE}/signup`)} />}
          </View>
        </Card>
        <Muted>By signing in you agree to Skyfly's Terms of Service and Privacy Policy (getskyfly.com/terms, /privacy).</Muted>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}
const s = StyleSheet.create({
  wrap: { padding: 20, paddingTop: 80 },
  brand: { fontSize: 34, fontWeight: '800', color: '#4f46e5', marginBottom: 4 },
  label: { fontWeight: '600', color: colors.text, marginTop: 8, marginBottom: 4 },
  input: { borderWidth: 1, borderColor: colors.border, borderRadius: 12, paddingHorizontal: 14, minHeight: 48, fontSize: 16, backgroundColor: '#fff' },
});
