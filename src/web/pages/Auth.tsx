import { useState } from "react";
import { api } from "../api";
import { Field, Form } from "../components/ui";

export function Auth({ route, token, signedIn }: { route: string; token?: string; signedIn: () => Promise<unknown> }) {
  const [needsCode, setNeedsCode] = useState(false);
  const email = <Field label="Email"><input name="email" type="email" required autoComplete="email" /></Field>;
  const newPassword = <Field label="Password (at least 10 characters)"><input name="password" type="password" required minLength={10} autoComplete="new-password" /></Field>;

  let title = "Welcome back";
  let body = (
    <Form key="login" submit="Sign in" onSubmit={async (v) => {
      try {
        await api("/auth/login", "POST", v);
      } catch (e: any) {
        if (e.code === "mfa_required") setNeedsCode(true);
        throw e;
      }
      await signedIn();
    }}>
      {email}
      <Field label="Password"><input name="password" type="password" required autoComplete="current-password" /></Field>
      {needsCode && <Field label="Authenticator or recovery code"><input name="code" required autoFocus autoComplete="one-time-code" /></Field>}
    </Form>
  );
  if (route === "signup") {
    title = "Create your account";
    body = (
      <Form key="signup" submit="Create account" success="Check your email to verify your address, then sign in." onSubmit={(v) => api("/auth/signup", "POST", v)}>
        <Field label="Name"><input name="name" required maxLength={80} autoComplete="name" /></Field>
        {email}{newPassword}
      </Form>
    );
  } else if (route === "forgot") {
    title = "Reset your password";
    body = <Form key="forgot" submit="Send reset link" success="If that account exists, a link is on its way." onSubmit={(v) => api("/auth/forgot", "POST", v)}>{email}</Form>;
  } else if (route === "reset" && token) {
    title = "Choose a new password";
    body = <Form key="reset" submit="Set password" success="Password changed. You can sign in." onSubmit={(v) => api("/auth/reset", "POST", { ...v, token })}>{newPassword}</Form>;
  }

  return (
    <main className="auth">
      <div className="card">
        <p className="brand">Eloquence<span>AI</span></p>
        <h1>{title}</h1>
        {body}
        <p className="row between wrap">
          {route !== "login" && <a href="#/login">Sign in</a>}
          {route !== "signup" && <a href="#/signup">Create account</a>}
          {route === "login" && <a href="#/forgot">Forgot password?</a>}
        </p>
      </div>
    </main>
  );
}
