import { PaopaoRuntime } from "./packages/runtime/src/index.ts";

async function testWebFetch() {
  const repoRoot = process.cwd();
  console.log("Initializing runtime with repoRoot:", repoRoot);
  const runtime = new PaopaoRuntime({ repoRoot });
  
  console.log("Calling WebFetch tool through pythonSidecarClient...");
  try {
    const client = (runtime as any).pythonSidecarClient;
    if (!client) {
        console.error("Client not found on runtime");
        return;
    }
    const response = await client.callCapability({
      capability: "web.fetch",
      payload: { url: "https://www.example.com", extraction_mode: "article" }
    });
    
    console.log("Response OK:", response.ok);
    if (response.ok) {
      console.log("Title:", response.data.title);
      console.log("Content Preview:", response.data.content_markdown.slice(0, 100));
    } else {
      console.error("Error:", response.error);
    }
  } catch (err: any) {
    console.error("Caught error:", err.message);
    if (err.stack) console.error(err.stack);
  } finally {
      // The sidecar might still be running, but it should exit with the process 
      // because of the registerCleanup in PythonSidecarManager.
  }
}

testWebFetch();
