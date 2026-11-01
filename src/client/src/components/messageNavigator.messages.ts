import { message } from "../localization/service";

export default {
  title: message("Jump to message", "Readable message index dialog title and accessible name"),
  loadingTitle: message("Loading message navigator", "Accessible name while the full history index loads"),
  loading: message("Loading message index…", "Full message index loading status"),
  close: message("Close message navigator", "Accessible name for the dialog close control"),
  overview: message<{ count: number; page: number; pages: number }>("{count, number} messages / Page {page, number} of {pages, number}", "Message index total and current page"),
  incomplete: message("The full message index could not be loaded. Showing available messages.", "Incomplete index warning after a failed or retired history read"),
  retry: message("Retry", "Retry loading the complete message index"),
  role: message("Role", "Message index role column"),
  preview: message("Preview", "Message index preview column"),
  state: message("State", "Message index current state column"),
  list: message("Messages", "Accessible name for the keyboard-navigable message list"),
  range: message<{ from: number; to: number; count: number }>("Showing {from, number}–{to, number} of {count, number}", "Current message index page range"),
  pages: message("Message pages", "Accessible name for message index pagination"),
  previousPage: message("Previous page", "Go to the previous message index page"),
  nextPage: message("Next page", "Go to the next message index page"),
  page: message<{ page: number }>("Page {page, number}", "Accessible name for a numbered pagination button"),
  speaker: message<{ role: string }>("{role, select, assistant {Agent} other {You}}", "Readable message speaker in the index"),
  current: message("Current", "Current message indicator"),
  row: message<{ role: string; position: number; current: string; preview: string }>("{role, select, assistant {Agent} other {You}} message {position, number}{current, select, yes {, current} other {}}: {preview}", "Accessible name for a selectable message index row"),
  image: message("Image attachment", "Preview of a readable image-only message"),
};
