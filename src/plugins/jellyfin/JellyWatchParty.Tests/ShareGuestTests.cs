using System.Reflection;
using System.Security.Claims;
using Jellyfin.Database.Implementations.Entities;
using JellyWatchParty.Plugin.Controllers;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.AspNetCore.Mvc.Routing;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Moq;
using Xunit;

namespace JellyWatchParty.Plugin.Tests;

public class ShareGuestTests
{
    [Theory]
    [InlineData("Jellyfin.Plugin.ShareLinks.Services.GuestAuthenticationProvider", true)]
    [InlineData("Jellyfin.Server.Implementations.Users.DefaultAuthenticationProvider", false)]
    public void OnlyInvitedGuestsAreRefused(string provider, bool refused)
    {
        var user = new User("someone", provider, "reset");
        var users = new Mock<IUserManager>();
        users.Setup(m => m.GetUserById(user.Id)).Returns(user);
        var http = new DefaultHttpContext
        {
            RequestServices = new ServiceCollection().AddSingleton(users.Object).BuildServiceProvider(),
            User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("Jellyfin-UserId", user.Id.ToString("N"))]))
        };
        var context = new ActionExecutingContext(
            new ActionContext(http, new RouteData(), new ActionDescriptor()), [], new Dictionary<string, object?>(), new object());

        new RefuseShareGuestsAttribute().OnActionExecuting(context);

        Assert.Equal(refused, context.Result is StatusCodeResult { StatusCode: 403 });
    }

    [Fact]
    public void EveryBridgeEndpointRefusesGuestsAndTheTokenDoesNot()
    {
        var routes = typeof(JellyWatchPartyController).GetMethods()
            .Select(m => (Route: m.GetCustomAttribute<HttpMethodAttribute>()?.Template, Closed: m.GetCustomAttribute<RefuseShareGuestsAttribute>() != null))
            .Where(m => m.Route != null).ToList();

        Assert.Equal(5, routes.Count(m => m.Route!.StartsWith("Bridge/", StringComparison.Ordinal)));
        Assert.All(routes, m => Assert.Equal(m.Route!.StartsWith("Bridge/", StringComparison.Ordinal), m.Closed));
    }
}
