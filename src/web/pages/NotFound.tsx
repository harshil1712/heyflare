import { Link } from "react-router-dom";

export default function NotFound() {
  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8">
      <div className="text-[15px] font-medium">Nothing here</div>
      <p className="text-sm text-muted-foreground">That page doesn't exist.</p>
      <Link to="/" className="text-sm underline underline-offset-2">Back to inbox</Link>
    </div>
  );
}
