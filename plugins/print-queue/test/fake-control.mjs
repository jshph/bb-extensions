// Stands in for scripts/p1s_control.py: argv = [printerDir, action, ...]. Echoes what it was asked to do.
const [, , printerDir, action, ...rest] = process.argv;
if (action === "hang") setInterval(() => {}, 1000);
else {
  console.log("library noise");
  console.log(JSON.stringify({ ok: action !== "fail", action, message: `${action} ${rest.join(" ")} @ ${printerDir}`.trim(), checks: [], state: "IDLE" }));
}
