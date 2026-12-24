import { headers } from "next/headers";
import { auth } from "@/auth";
import AuthorizationForm from "@/components/AuthorizationForm";
import SignInButton from "@/components/SignInButton";
import { requestOrigin } from "@/lib/mobile-auth";
import {
  isLoopbackUrl,
  pickAuthorizationParams,
  validateAuthorizationRequest,
} from "@/lib/oauth/protocol";
import { findClient } from "@/lib/oauth/store";

export const metadata = { title: "Connect an app to Sift" };

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
      <div className="w-full max-w-md bg-white shadow rounded-lg p-6 space-y-4">
        <h1 className="text-xl font-semibold text-gray-900 break-words">{title}</h1>
        {children}
      </div>
    </main>
  );
}

export default async function NewAuthorizationPage({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>;
}) {
  const origin = requestOrigin({ headers: headers(), url: "http://localhost:3003" });
  const params = pickAuthorizationParams(searchParams);
  const request = await validateAuthorizationRequest(params, origin, findClient);

  if ("problem" in request) {
    return (
      <Card title="Sift can't connect this app">
        <p className="text-gray-600">{request.problem}</p>
      </Card>
    );
  }

  const session = await auth();
  if (!session?.user?.id) {
    return (
      <Card title={`Sign in to connect ${request.client.name}`}>
        <p className="text-gray-600">
          You&apos;ll choose whether to give it access after you sign in.
        </p>
        <SignInButton
          callbackUrl={`/oauth/authorizations/new?${new URLSearchParams(params as Record<string, string>)}`}
        />
      </Card>
    );
  }

  const destination = new URL(request.redirectUri);
  return (
    <Card title={`Connect ${request.client.name} to Sift?`}>
      <p className="text-gray-600 break-words">
        Signed in as <span className="font-medium text-gray-900">{session.user.email}</span>
      </p>
      <div>
        <p className="text-gray-600">This app will be able to:</p>
        <ul className="mt-2 list-disc pl-5 space-y-1 text-gray-900">
          <li>Read your tags, and the sender, subject and preview of your emails</li>
          <li>Archive threads in Sift and Gmail</li>
          <li>Change your threads&apos; tags, and how Sift tags similar mail from now on</li>
          <li>Create tasks from your emails in Asana, Todoist or Crew</li>
          <li>Save the full content of your emails to Readwise Reader</li>
        </ul>
      </div>
      <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-900 break-words">
        Access will be sent to{" "}
        <strong>
          {isLoopbackUrl(destination) ? "an app on this computer" : destination.host}
        </strong>
        . Apps choose their own names and Sift can&apos;t verify them, so only allow this if you
        just started connecting it yourself.
      </div>
      <AuthorizationForm params={params} />
      <p className="text-sm text-gray-500">You can disconnect it any time in Sift&apos;s settings.</p>
    </Card>
  );
}
