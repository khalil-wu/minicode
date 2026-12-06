"""Local desktop Git preferences; saving never executes a Git operation."""
from fastapi import APIRouter, Depends, HTTPException, Response

from backend.api.i18n import bind_request_locale, t_api
from backend.services.git_settings_service import GitPreferences, get_git_preferences, update_git_preferences


router = APIRouter(dependencies=[Depends(bind_request_locale)])


@router.get("/api/settings/git")
def get_git_settings(response: Response) -> GitPreferences:
    response.headers["Cache-Control"] = "no-store"
    return get_git_preferences()


@router.put("/api/settings/git")
def put_git_settings(request: GitPreferences, response: Response) -> GitPreferences:
    response.headers["Cache-Control"] = "no-store"
    try:
        return update_git_preferences(request)
    except ValueError as error:
        raise HTTPException(422, str(error)) from error
    except OSError as error:
        raise HTTPException(500, t_api("settings.git_save_failed", error=error)) from error
