import { Empty } from "@cloudflare/kumo";
import { Link } from "react-router-dom";

export default function NotFound() {
  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8">
      <Empty title="Nothing here" description="That page doesn't exist." />
      <Link to="/" className="text-sm underline underline-offset-2">Back to inbox</Link>
    </div>
  );
}
