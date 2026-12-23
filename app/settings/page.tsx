import { auth } from "@/auth";
import { redirect } from "next/navigation";
import TaskManagerPreference from "@/components/TaskManagerPreference";
import TimezonePreference from "@/components/TimezonePreference";
import AsanaSettings from "@/components/AsanaSettings";
import TodoistSettings from "@/components/TodoistSettings";
import CrewSettings from "@/components/CrewSettings";
import ReaderSettings from "@/components/ReaderSettings";
import ConnectedApps from "@/components/ConnectedApps";
import { mcpResourceUrl } from "@/lib/oauth/protocol";
import { requestOrigin } from "@/lib/mobile-auth";
import { headers } from "next/headers";
import Link from "next/link";
import { SignOutButton } from "@/components/SignOutButton";
import { ReconnectGoogleButton } from "@/components/ReconnectGoogleButton";

export default async function SettingsPage() {
  const session = await auth();

  if (!session) {
    redirect("/");
  }

  const origin = requestOrigin({ headers: headers(), url: "http://localhost:3003" });

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <div className="mb-8">
          <Link
            href="/dashboard"
            className="text-blue-600 hover:text-blue-800 text-sm flex items-center gap-1 mb-4"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M15 19l-7-7 7-7"
              />
            </svg>
            Back to Dashboard
          </Link>
          <h1 className="text-3xl font-bold text-gray-900">Settings</h1>
          <p className="text-gray-600 mt-1">
            Manage your integrations and preferences
          </p>
        </div>

        <div className="space-y-6">
          <TaskManagerPreference />
          <TimezonePreference />
          <AsanaSettings />
          <TodoistSettings />
          <CrewSettings />
          <ReaderSettings />
          <ConnectedApps mcpUrl={mcpResourceUrl(origin)} />

          <div className="bg-white shadow rounded-lg p-6">
            <h2 className="text-lg font-semibold text-gray-900 mb-4">
              Account
            </h2>
            <div className="space-y-4">
              <div>
                <p className="text-sm text-gray-600 mb-2">
                  Signed in as {session.user?.email}
                </p>
              </div>
              <div className="pt-4 border-t border-gray-200">
                <div className="mb-4">
                  <p className="text-sm text-gray-600 mb-2">
                    Having issues with email sync? Re-connect your Google account to refresh permissions.
                  </p>
                  <ReconnectGoogleButton />
                </div>
              </div>
              <div className="pt-4 border-t border-gray-200">
                <SignOutButton />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
