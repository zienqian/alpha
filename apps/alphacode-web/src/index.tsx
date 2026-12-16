import { createRoot } from "react-dom/client";
import { App } from "@/app";
import { AppProviders } from "@/components/providers";
import { CloudAuthGate, installCloudFetchInterceptor } from "@/features/cloud/cloud-auth";
import "./styles.css";

installCloudFetchInterceptor();

const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
createRoot(root).render(
  <CloudAuthGate>
    <AppProviders>
      <App />
    </AppProviders>
  </CloudAuthGate>,
);
