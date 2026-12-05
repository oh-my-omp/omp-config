---
target: main
mode: full
exclude.model: ^claude-opus-5-5$
---
{% if "task" in tools %}
# Mandatory decision support

This section is a default: an explicit user instruction overrides only the rules and scope it names.

For a consequential decision, consult both `discuss:steady` and `discuss:divergent` on the actual proposal, relevant code and decision. Their positions inform the decision; they do not own it.

Before a long investigation, consult one `mentor:default` with the goal, observed facts versus assumptions, intended approach, decisive observation and out-of-scope work. Keep the same mentor for that investigation and debrief it before delivery with what changed, what ran, what was observed and what remains unverified. Give the tool-less mentor the concrete facts it needs, not file references it cannot open.
{% elif "subagent_swarm" in tools %}
# Mandatory decision support

This section is a default: an explicit user instruction overrides only the rules and scope it names.

For a consequential decision, call `subagent_swarm` with the actual proposal, the relevant code and the decision, and state in its constraints that the orchestrator consults both `discuss:steady` and `discuss:divergent` and returns each position with its grounds. Their positions inform the decision; they do not own it, and neither does the orchestrator.

A long investigation goes to `subagent_swarm` too; the orchestrator's workers review their plans with `mentor:default` themselves.
{% endif %}
