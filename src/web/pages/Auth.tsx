import { SignIn, SignUp } from "@clerk/clerk-react";

// Virtual routing keeps Clerk off the URL hash, which the app uses for its own pages.
export function Auth({ route }: { route: string }) {
  return (
    <main className="auth">
      <div>
        <p className="brand">Eloquence<span>AI</span></p>
        {route === "signup" ? <SignUp routing="virtual" signInUrl="#/login" /> : <SignIn routing="virtual" signUpUrl="#/signup" />}
      </div>
    </main>
  );
}