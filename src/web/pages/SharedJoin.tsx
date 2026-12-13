import { useEffect, useState } from "react";
import { api } from "../api";
import { Alert } from "../components/ui";

/** Opens a share link: turns it into access for the signed-in person, then shows the document. */
export function SharedJoin({ token }: { token: string }) {
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    api<{ documentId: string }>("/shared/join", "POST", { token }).then(
      (result) => { if (live) location.hash = `#/shared/${result.documentId}`; },
      (e) => { if (live) setError(e.message); },
    );
    return () => { live = false; };
  }, [token]);

  return (
    <main className="page narrow">
      <h1>{error ? "This link did not work" : "Opening the shared document…"}</h1>
      <Alert>{error}</Alert>
      {error && <p><a className="btn" href="#/documents">Go to my documents</a></p>}
    </main>
  );
}
