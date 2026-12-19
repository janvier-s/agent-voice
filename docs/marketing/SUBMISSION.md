# Listing AgentVoice in the Orca community catalog

Prepared, not submitted. Nothing here has been run yet. Source: Orca's
`docs/reference/plugin-authoring.md` (sections 4 and 5), `plugin-catalog.md` and
`plugin-listing-policy.md`, and the README of `stablyai/orca-community-plugins`.

## How listing works

The community catalog (`https://github.com/stablyai/orca-community-plugins`) is generated, not
edited by hand: there is no pull request to open. Its bot picks up GitHub repositories that carry
the `orca-plugin` topic, checks each release automatically and records it. The publisher is the
repository owner, so the plugin installs as `janvier-s.agent-voice`. Each listed version is
permanent: a version number and its commit can never change once listed.

## Before you start

- The listing policy is met: free, no tracking, no explicit content, no other brand's logo.
  Edge sends text to Microsoft and the README says so.
- Decide which branch to publish from. Listing reads tags, so merge this branch into `main`
  first if you want `main` to be the public face of the repository.

## Steps

1. Check the plugin:

   ```sh
   orca plugin validate .
   orca plugin check .
   orca plugin test .
   ```

2. Commit, push, then tag the release commit with the manifest version and push the tag:

   ```sh
   git tag -a v1.25.18 -m v1.25.18
   git push origin v1.25.18
   ```

3. Add the topic that the catalog looks for:

   ```sh
   gh repo edit janvier-s/agent-voice --add-topic orca-plugin
   ```

4. Wait for the catalog bot, then check the listing at
   `https://orca.dev/plugins/janvier-s/agent-voice` (and the catalog's `status.json` if it does
   not appear). Directory CI runs `orca plugin validate` against the latest Orca release and
   re-encodes the images.

5. Optional: add an install link to the README once it is listed:

   ```md
   [Open in Orca](https://orca.dev/plugins/janvier-s.agent-voice?catalog=community)
   ```

## Release entry

`orca plugin release-entry .` prints the entry a catalog needs for a commit (version, full
commit SHA, content hash, execution, minimum Orca, contributions, capabilities). The community
bot computes this itself; you only need it for a catalog you run yourself, as the `releases`
item of:

```json
{
  "id": "janvier-s.agent-voice",
  "source": { "kind": "git", "url": "https://github.com/janvier-s/agent-voice.git", "ref": "main" },
  "releases": [{ "...": "paste the printed entry" }]
}
```

The entry printed for the 1.25.18 listing commit is in `release-entry.json` next to this file.
Rerun the command after any later commit, because the commit and content hash change.

## Later releases

Bump `version` in `orca-plugin.json`, commit, tag `v<version>`, push the tag. Updates that ask
for nothing new install for users without a new approval.
