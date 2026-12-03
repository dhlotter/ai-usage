use semver::Version;
use serde::{Deserialize, Serialize};
use std::{io::Read, time::Duration};

const RELEASE_API: &str = "https://api.github.com/repos/dhlotter/ai-usage/releases/latest";
const RELEASE_PAGE: &str = "https://github.com/dhlotter/ai-usage/releases/tag/";
const CHECK_ERROR: &str = "Could not check GitHub for updates. Try again in a moment.";

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    draft: bool,
    prerelease: bool,
}

#[derive(Debug, Serialize)]
pub struct AvailableUpdate {
    version: String,
    release_url: String,
}

fn available_update(current: &Version, release: Release) -> Result<Option<AvailableUpdate>, &'static str> {
    let tag = release.tag_name;
    let latest = Version::parse(tag.strip_prefix('v').ok_or(CHECK_ERROR)?).map_err(|_| CHECK_ERROR)?;
    if release.draft || release.prerelease || !latest.pre.is_empty() {
        return Err(CHECK_ERROR);
    }
    Ok(latest.cmp_precedence(current).is_gt().then(|| AvailableUpdate {
        version: latest.to_string(),
        release_url: format!("{RELEASE_PAGE}{tag}"),
    }))
}

#[tauri::command]
pub async fn check_for_updates(app: tauri::AppHandle) -> Result<Option<AvailableUpdate>, &'static str> {
    let current = app.package_info().version.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let response = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(8))
            .redirects(0)
            .build()
            .get(RELEASE_API)
            .set("User-Agent", "AI Usage update check")
            .set("Accept", "application/vnd.github+json")
            .call()
            .map_err(|_| CHECK_ERROR)?;
        let release = serde_json::from_reader(response.into_reader().take(256 * 1024))
            .map_err(|_| CHECK_ERROR)?;
        available_update(&current, release)
    })
    .await
    .map_err(|_| CHECK_ERROR)?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(tag: &str, draft: bool, prerelease: bool) -> Result<Option<AvailableUpdate>, &'static str> {
        available_update(&Version::new(0, 2, 7), Release { tag_name: tag.into(), draft, prerelease })
    }

    #[test]
    fn newer_stable_release_returns_version_and_fixed_repo_url() {
        let result = check("v0.2.10", false, false).unwrap().unwrap();
        assert_eq!(result.version, "0.2.10");
        assert_eq!(result.release_url, "https://github.com/dhlotter/ai-usage/releases/tag/v0.2.10");
    }

    #[test]
    fn same_and_older_releases_do_not_offer_an_update() {
        for tag in ["v0.2.6", "v0.2.7", "v0.2.7+metadata"] {
            assert!(check(tag, false, false).unwrap().is_none());
        }
    }

    #[test]
    fn draft_prerelease_and_invalid_tags_are_not_reported_as_up_to_date() {
        assert!(check("v0.2.8", true, false).is_err());
        assert!(check("v0.2.8", false, true).is_err());
        assert!(check("v0.2.8-rc.1", false, false).is_err());
        assert!(check("v0.2.8/other", false, false).is_err());
    }
}
