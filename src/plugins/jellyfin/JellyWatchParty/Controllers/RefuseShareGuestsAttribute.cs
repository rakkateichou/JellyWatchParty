using System.Security.Claims;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.DependencyInjection;

namespace JellyWatchParty.Plugin.Controllers;

/// <summary>
/// Keeps accountless ShareLinks guests away from an endpoint. An admin has to
/// let guests reach this plugin for invitations to work, but that is meant for
/// joining a room, not for seeing or controlling what other people play.
/// </summary>
[AttributeUsage(AttributeTargets.Method)]
public sealed class RefuseShareGuestsAttribute : ActionFilterAttribute
{
    // ShareLinks marks the accounts it makes with its own provider, and a guest
    // cannot change that.
    internal const string GuestProviderPrefix = "Jellyfin.Plugin.ShareLinks.";

    /// <inheritdoc />
    public override void OnActionExecuting(ActionExecutingContext context)
    {
        var claim = context.HttpContext.User.FindFirst("Jellyfin-UserId")?.Value
            ?? context.HttpContext.User.FindFirst(ClaimTypes.NameIdentifier)?.Value;
        if (!Guid.TryParse(claim, out var userId) || userId == Guid.Empty)
        {
            return;
        }

        var user = context.HttpContext.RequestServices.GetRequiredService<IUserManager>().GetUserById(userId);
        if (user?.AuthenticationProviderId?.StartsWith(GuestProviderPrefix, StringComparison.Ordinal) == true)
        {
            context.Result = new StatusCodeResult(403);
        }
    }
}
