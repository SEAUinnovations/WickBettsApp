import React, { useState } from 'react';
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import * as WebBrowser from 'expo-web-browser';
import { useRouter } from 'expo-router';
import { useClerk } from '@clerk/expo';
import { useSignIn } from '@clerk/expo/legacy';
import { useColors } from '@/hooks/useColors';
import { GoogleSignInButton } from '@/components/GoogleSignInButton';

// Required: complete any pending auth sessions on startup
WebBrowser.maybeCompleteAuthSession();

const WB_LOGO = require('@/assets/images/wb-logo.png') as number;

/**
 * Sign-in screen. Supports both ways an account can be created in
 * app/sign-up.tsx:
 *  - email + password (any provider: Outlook, Hotmail, iCloud, Yahoo, Gmail…)
 *  - Google OAuth
 *
 * Previously this screen was Google-only, which locked out every member who
 * signed up with an email + password (e.g. an @outlook.com address).
 */
type Step = 'password' | 'second_factor' | 'reset_request' | 'reset_verify';

function clerkErrorMessage(err: unknown, fallback: string): string {
  return (err as { errors?: { longMessage?: string; message: string }[] })?.errors?.[0]?.longMessage
    ?? (err as { errors?: { message: string }[] })?.errors?.[0]?.message
    ?? (err instanceof Error ? err.message : fallback);
}

export default function LoginScreen() {
  const router = useRouter();
  const colors = useColors();
  const { signIn, isLoaded } = useSignIn();
  const { setActive } = useClerk();

  const [step, setStep] = useState<Step>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');

  const finish = async (status: string | null, sessionId: string | null) => {
    if (status === 'complete' && sessionId) {
      await setActive({ session: sessionId });
      // AuthGate in _layout.tsx redirects to /(tabs)
      return true;
    }
    return false;
  };

  /**
   * Clerk can require an extra email code (2FA, or "new device" client-trust
   * verification). Both are satisfied with an email_code second factor.
   */
  const startEmailSecondFactor = async () => {
    if (!signIn) return;
    await signIn.prepareSecondFactor({ strategy: 'email_code' });
    setCode('');
    setInfo(`We sent a 6-digit code to ${email.trim()}.`);
    setStep('second_factor');
  };

  const handlePasswordSignIn = async () => {
    if (!isLoaded || !signIn) return;
    setLoading(true);
    setError('');
    setInfo('');
    try {
      const result = await signIn.create({ identifier: email.trim(), password });
      if (await finish(result.status, result.createdSessionId)) return;
      const status = String(result.status);
      if (status === 'needs_second_factor' || status === 'needs_client_trust') {
        await startEmailSecondFactor();
      } else {
        setError('Sign-in could not be completed. Try "Forgot password?" below.');
      }
    } catch (err) {
      setError(clerkErrorMessage(err, 'Incorrect email or password.'));
    } finally {
      setLoading(false);
    }
  };

  const handleSecondFactor = async () => {
    if (!isLoaded || !signIn) return;
    setLoading(true);
    setError('');
    try {
      const result = await signIn.attemptSecondFactor({ strategy: 'email_code', code });
      if (!(await finish(result.status, result.createdSessionId))) {
        setError('Verification incomplete. Please try again.');
      }
    } catch (err) {
      setError(clerkErrorMessage(err, 'Invalid code. Please try again.'));
    } finally {
      setLoading(false);
    }
  };

  const handleResetRequest = async () => {
    if (!isLoaded || !signIn) return;
    setLoading(true);
    setError('');
    setInfo('');
    try {
      await signIn.create({ strategy: 'reset_password_email_code', identifier: email.trim() });
      setCode('');
      setNewPassword('');
      setInfo(`We sent a 6-digit reset code to ${email.trim()}.`);
      setStep('reset_verify');
    } catch (err) {
      setError(clerkErrorMessage(err, 'Could not send a reset code.'));
    } finally {
      setLoading(false);
    }
  };

  const handleResetVerify = async () => {
    if (!isLoaded || !signIn) return;
    setLoading(true);
    setError('');
    try {
      const result = await signIn.attemptFirstFactor({
        strategy: 'reset_password_email_code',
        code,
        password: newPassword,
      });
      if (await finish(result.status, result.createdSessionId)) return;
      const status = String(result.status);
      if (status === 'needs_second_factor' || status === 'needs_client_trust') {
        await startEmailSecondFactor();
      } else {
        setError('Password reset incomplete. Please try again.');
      }
    } catch (err) {
      setError(clerkErrorMessage(err, 'Invalid code or password.'));
    } finally {
      setLoading(false);
    }
  };

  const goTo = (next: Step) => {
    setError('');
    setInfo('');
    setCode('');
    setStep(next);
  };

  const inputStyle = [styles.input, { color: colors.foreground, borderColor: colors.border, backgroundColor: '#0f0d18' }];

  const primaryButton = (label: string, onPress: () => void, disabled: boolean) => (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      style={({ pressed }) => [
        styles.primaryButton,
        { backgroundColor: pressed ? '#6127a4' : '#7C3AED' },
        disabled && { opacity: 0.5 },
      ]}
    >
      {loading
        ? <ActivityIndicator size="small" color="#fff" />
        : <Text style={styles.primaryButtonText}>{label}</Text>}
    </Pressable>
  );

  const emailField = (
    <View style={styles.field}>
      <Text style={[styles.label, { color: colors.mutedForeground }]}>Email</Text>
      <TextInput
        style={inputStyle}
        value={email}
        onChangeText={setEmail}
        placeholder="you@example.com"
        placeholderTextColor={colors.mutedForeground}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="email-address"
        textContentType="emailAddress"
        autoComplete="email"
      />
    </View>
  );

  const codeField = (
    <View style={styles.field}>
      <Text style={[styles.label, { color: colors.mutedForeground }]}>Verification code</Text>
      <TextInput
        style={[...inputStyle, styles.codeInput]}
        value={code}
        onChangeText={setCode}
        placeholder="000000"
        placeholderTextColor={colors.mutedForeground}
        keyboardType="number-pad"
        textContentType="oneTimeCode"
        maxLength={6}
        autoFocus
      />
    </View>
  );

  return (
    <View style={[styles.root, { backgroundColor: colors.background }]}>
      {/* Ambient gradient */}
      <LinearGradient
        colors={['#1a0a2e', '#08070D']}
        style={StyleSheet.absoluteFill}
        start={{ x: 0.5, y: 0 }}
        end={{ x: 0.5, y: 0.6 }}
      />

      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {/* Brand mark */}
          <View style={styles.brandRow}>
            <Image source={WB_LOGO} style={styles.logo} resizeMode="contain" />
            <View>
              <Text style={[styles.brandName, { color: colors.foreground }]}>WICK BETTS</Text>
              <Text style={[styles.brandSub, { color: colors.mutedForeground }]}>PRIVATE MARKET INTELLIGENCE</Text>
            </View>
          </View>

          {/* Hero copy */}
          <View style={styles.hero}>
            <Text style={[styles.headline, { color: colors.foreground }]}>
              Read the setup.{'\n'}Not just the call.
            </Text>
            <Text style={[styles.subline, { color: colors.mutedForeground }]}>
              Real-time signals, options Greeks, and market intelligence — reserved for members.
            </Text>
          </View>

          {step === 'password' && (
            <>
              {emailField}
              <View style={styles.field}>
                <Text style={[styles.label, { color: colors.mutedForeground }]}>Password</Text>
                <TextInput
                  style={inputStyle}
                  value={password}
                  onChangeText={setPassword}
                  placeholder="Your password"
                  placeholderTextColor={colors.mutedForeground}
                  secureTextEntry
                  textContentType="password"
                  autoComplete="password"
                  onSubmitEditing={() => void handlePasswordSignIn()}
                />
              </View>

              {error ? <Text style={styles.errorText}>{error}</Text> : null}

              {primaryButton('Sign in →', () => void handlePasswordSignIn(), loading || !email || !password)}

              <Pressable onPress={() => goTo('reset_request')} style={styles.linkButton}>
                <Text style={[styles.linkText, { color: '#a78bfa' }]}>Forgot password?</Text>
              </Pressable>

              <View style={styles.dividerRow}>
                <View style={[styles.dividerLine, { backgroundColor: colors.border }]} />
                <Text style={[styles.dividerText, { color: colors.mutedForeground }]}>or</Text>
                <View style={[styles.dividerLine, { backgroundColor: colors.border }]} />
              </View>

              {/* Google sign-in — plain sign-in, no referral code to attribute here (that only applies coming from a referral link, which routes through sign-up). */}
              <GoogleSignInButton onError={setError} />
            </>
          )}

          {step === 'second_factor' && (
            <>
              <Text style={[styles.heading, { color: colors.foreground }]}>Check your email</Text>
              {info ? <Text style={[styles.subline, styles.infoText, { color: colors.mutedForeground }]}>{info}</Text> : null}
              {codeField}
              {error ? <Text style={styles.errorText}>{error}</Text> : null}
              {primaryButton('Verify →', () => void handleSecondFactor(), loading || code.length < 6)}
              <Pressable onPress={() => goTo('password')} style={styles.linkButton}>
                <Text style={[styles.linkText, { color: colors.mutedForeground }]}>← Back to sign in</Text>
              </Pressable>
            </>
          )}

          {step === 'reset_request' && (
            <>
              <Text style={[styles.heading, { color: colors.foreground }]}>Reset your password</Text>
              <Text style={[styles.subline, styles.infoText, { color: colors.mutedForeground }]}>
                Enter the email you signed up with and we'll send you a reset code.
              </Text>
              {emailField}
              {error ? <Text style={styles.errorText}>{error}</Text> : null}
              {primaryButton('Send reset code →', () => void handleResetRequest(), loading || !email)}
              <Pressable onPress={() => goTo('password')} style={styles.linkButton}>
                <Text style={[styles.linkText, { color: colors.mutedForeground }]}>← Back to sign in</Text>
              </Pressable>
            </>
          )}

          {step === 'reset_verify' && (
            <>
              <Text style={[styles.heading, { color: colors.foreground }]}>Choose a new password</Text>
              {info ? <Text style={[styles.subline, styles.infoText, { color: colors.mutedForeground }]}>{info}</Text> : null}
              {codeField}
              <View style={styles.field}>
                <Text style={[styles.label, { color: colors.mutedForeground }]}>New password</Text>
                <TextInput
                  style={inputStyle}
                  value={newPassword}
                  onChangeText={setNewPassword}
                  placeholder="8+ characters"
                  placeholderTextColor={colors.mutedForeground}
                  secureTextEntry
                  textContentType="newPassword"
                />
              </View>
              {error ? <Text style={styles.errorText}>{error}</Text> : null}
              {primaryButton('Reset & sign in →', () => void handleResetVerify(), loading || code.length < 6 || newPassword.length < 8)}
              <Pressable onPress={() => goTo('reset_request')} style={styles.linkButton}>
                <Text style={[styles.linkText, { color: colors.mutedForeground }]}>Didn't get a code? Send again</Text>
              </Pressable>
            </>
          )}

          {/* Sign up link */}
          <View style={styles.signUpRow}>
            <Text style={[styles.signUpText, { color: colors.mutedForeground }]}>New here? </Text>
            <Pressable onPress={() => router.push('/sign-up' as never)}>
              <Text style={[styles.signUpLink, { color: '#a78bfa' }]}>Create an account</Text>
            </Pressable>
          </View>

          <Text style={[styles.disclaimer, { color: colors.mutedForeground }]}>
            Sign in to access signals, news, and market intelligence.
          </Text>

          <Text style={[styles.footer, { color: colors.mutedForeground }]}>
            WICK BETTS · PRIVATE MARKET INTELLIGENCE
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  content: {
    flexGrow: 1,
    paddingHorizontal: 28,
    paddingTop: 72,
    paddingBottom: 32,
    justifyContent: 'center',
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    marginBottom: 40,
  },
  logo: { width: 72, height: 72 },
  brandName: {
    fontSize: 16,
    fontFamily: 'Inter_700Bold',
    letterSpacing: 2,
  },
  brandSub: {
    fontSize: 9,
    fontFamily: 'Inter_600SemiBold',
    letterSpacing: 1.5,
    marginTop: 3,
  },
  hero: { marginBottom: 32 },
  headline: {
    fontSize: 36,
    fontFamily: 'Inter_700Bold',
    letterSpacing: -1,
    lineHeight: 42,
    marginBottom: 16,
  },
  subline: {
    fontSize: 14,
    fontFamily: 'Inter_400Regular',
    lineHeight: 22,
  },
  heading: { fontSize: 24, fontFamily: 'Inter_700Bold', marginBottom: 8, lineHeight: 30 },
  infoText: { marginBottom: 20 },
  field: { marginBottom: 16 },
  label: { fontSize: 12, fontFamily: 'Inter_600SemiBold', letterSpacing: 0.5, marginBottom: 8, textTransform: 'uppercase' },
  input: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
    fontSize: 15,
    fontFamily: 'Inter_400Regular',
  },
  codeInput: { textAlign: 'center', fontSize: 24, fontFamily: 'Inter_700Bold', letterSpacing: 8 },
  primaryButton: {
    borderRadius: 14,
    paddingVertical: 16,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 8,
    minHeight: 52,
  },
  primaryButtonText: { color: '#ffffff', fontSize: 15, fontFamily: 'Inter_700Bold' },
  linkButton: { alignItems: 'center', paddingVertical: 14 },
  linkText: { fontSize: 14, fontFamily: 'Inter_500Medium' },
  dividerRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginVertical: 12 },
  dividerLine: { flex: 1, height: 1 },
  dividerText: { fontSize: 12, fontFamily: 'Inter_500Medium' },
  errorText: { color: '#ef4444', fontSize: 13, fontFamily: 'Inter_400Regular', marginBottom: 12 },
  signUpRow: { flexDirection: 'row', justifyContent: 'center', marginBottom: 20, marginTop: 24 },
  signUpText: { fontSize: 14, fontFamily: 'Inter_400Regular' },
  signUpLink: { fontSize: 14, fontFamily: 'Inter_600SemiBold' },
  disclaimer: {
    fontSize: 11,
    fontFamily: 'Inter_400Regular',
    textAlign: 'center',
    lineHeight: 17,
    paddingHorizontal: 12,
  },
  footer: {
    textAlign: 'center',
    fontSize: 9,
    fontFamily: 'Inter_700Bold',
    letterSpacing: 1.5,
    marginTop: 32,
  },
});
