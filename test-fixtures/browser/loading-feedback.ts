import { LitElement } from "lit";
import { initialAppState } from "../../src/client/src/appState";
import { PiWebApp } from "../../src/client/src/components/PiWebApp";
import { ProjectController } from "../../src/client/src/controllers/projectController";

// Keep the real shell and navigation controllers, without daemon startup and plugin discovery.
class LoadingFeedbackFixture extends PiWebApp {
  override connectedCallback(): void { LitElement.prototype.connectedCallback.call(this); }
}
customElements.define("loading-feedback-fixture", LoadingFeedbackFixture);
const app = new LoadingFeedbackFixture();
const state = initialAppState();
state.mainView = matchMedia("(max-width: 760px)").matches ? "navigation" : "chat";
state.machines = [{ id: "local", name: "Fixture", kind: "local", status: "online", createdAt: "", updatedAt: "" }];
Reflect.set(app, "state", state);
Reflect.set(app, "loadPluginsForSelectedMachine", () => Promise.resolve());
document.body.append(app);
const projects: unknown = Reflect.get(app, "projects");
if (!(projects instanceof ProjectController)) throw new Error("Missing project controller");
void projects.loadProjects();
