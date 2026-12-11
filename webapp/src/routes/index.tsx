import { createFileRoute } from "@tanstack/react-router";
import { UnityApp } from "@/components/unity/app";

export const Route = createFileRoute("/")({
  component: UnityApp,
});
