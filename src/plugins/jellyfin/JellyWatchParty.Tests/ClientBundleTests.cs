using JellyWatchParty.Plugin.Controllers;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using Xunit;

namespace JellyWatchParty.Plugin.Tests;

public class ClientBundleTests
{
    [Fact]
    public void ServedScriptContainsOrderedModulesWithoutNetworkLoader()
    {
        var (script, etag) = JellyWatchPartyController.LoadScriptFromResource();
        Assert.DoesNotContain("/* JWP_BUNDLED_MODULES */", script);
        Assert.DoesNotContain("loadScript(", script);
        Assert.Contains("const start = () => JWP.app.init();", script);
        Assert.Contains("DOMContentLoaded", script);
        Assert.True(script.IndexOf("// Client module: state.js", StringComparison.Ordinal)
            < script.IndexOf("// Client module: app/lifecycle.js", StringComparison.Ordinal));
        Assert.Contains("Connecting to room…", script);
        Assert.Contains("Wait until the owner of the room picks a title.", script);
        Assert.StartsWith("\"", etag);
        Assert.Equal(etag, JellyWatchPartyController.LoadScriptFromResource().ETag);
    }

    [Fact]
    public void ReturningBrowsersKeepTheirCopyAndOnlyAskWhetherItIsCurrent()
    {
        var first = Controller();
        first.GetClientScript();
        var headers = first.Response.Headers;
        Assert.Equal("no-cache", headers.CacheControl.ToString());

        var second = Controller();
        second.Request.Headers.IfNoneMatch = headers.ETag;
        var answer = Assert.IsType<StatusCodeResult>(second.GetClientScript());
        Assert.Equal(StatusCodes.Status304NotModified, answer.StatusCode);
    }

    private static JellyWatchPartyController Controller() => new(NullLogger<JellyWatchPartyController>.Instance, null!)
    {
        ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
    };
}
