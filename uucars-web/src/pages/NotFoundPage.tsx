import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";

export default function NotFoundPage() {
  return (
    <div
      className="flex min-h-screen flex-col items-center
                    justify-center gap-4 text-center"
    >
      <p className="font-display text-6xl text-border-strong" aria-hidden="true">404</p>
      <h1 className="page-title">Page Not Found</h1>
      <p className="text-text-secondary">
        The page you're looking for doesn't exist.
      </p>
      <Button asChild variant="accent">
        <Link to="/">Back to Home</Link>
      </Button>
    </div>
  );
}
