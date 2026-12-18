import App from "../components/App";
import { AuthGate } from "../components/AuthGate";

export default function Home() {
  return (
    <AuthGate>
      <App />
    </AuthGate>
  );
}
