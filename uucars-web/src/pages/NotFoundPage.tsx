import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";

export default function NotFoundPage() {
  return (
    <div
      className="flex min-h-screen flex-col items-center
                    justify-center gap-4 text-center"
    >
      <h1 className="text-6xl font-bold text-border-strong">404</h1>
      <h2 className="text-2xl font-semibold">Page Not Found</h2>
      <p className="text-text-secondary">
        The page you're looking for doesn't exist.
      </p>
      <Button asChild>
        <Link to="/">Back to Home</Link>
      </Button>
    </div>
  );
}
