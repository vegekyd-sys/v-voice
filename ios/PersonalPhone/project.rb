# Generate a scratch project. The shipping Xcode project must stay independent of this fork.
require "yaml"
require "digest"
require "json"
require "fileutils"
v = YAML.load_file("project.yml")
poki = YAML.load_file("native/ios-app/project-base.yml")
engine = poki.fetch("targets").fetch("Poki")
# Review dependencies, embedded capability declarations and imported Info.plist values
# before allowing a new upstream revision into the generated project.
imported = %w[NSBonjourServices LSApplicationQueriesSchemes UIAppFonts]
properties = engine.fetch("info").fetch("properties")
contract = [poki["packages"], engine["dependencies"], properties.select { |k,_| imported.include?(k) }, engine["entitlements"]]
digest = Digest::SHA256.hexdigest(JSON.generate(contract))
reviewed = %w[
  73a5b12163d1720658e9a2b6a3e10761cde4249749710e515ae2b6d01ee89c0d
  a6e9b24f2b6c9dbd09c939e6e166b2eff49e3fc22a05f2d62d534e87c8c38d9b
]
abort "Review Poki dependencies and capabilities (#{digest})" unless reviewed.include?(digest)
v["packages"].merge!(poki["packages"].reject { |k,_| k == "WebRTC" })
v["packages"]["PokiCore"]["path"] = "native/ios/PokiCore"
t = v["targets"]
app = t.fetch("VVoice")
app["dependencies"] << {"target"=>"PhoneEngine"}
deps = engine["dependencies"].reject { |d| d["target"] }
# The app owns the Swift packages and their resource bundles. Linking them into both
# the static library and the host duplicates SwiftPM object files.
maps = %w[
  $(BUILD_DIR)/../../SourcePackages/checkouts/swift-numerics/Sources/_NumericsShims/include/module.modulemap
  $(OBJROOT)/GeneratedModuleMaps-$(PLATFORM_NAME)/cLogSupport.modulemap
  $(BUILD_DIR)/../../SourcePackages/checkouts/mlx-swift/Source/Cmlx/include/module.modulemap
  $(OBJROOT)/GeneratedModuleMaps-$(PLATFORM_NAME)/yyjson.modulemap
]
app["dependencies"] += deps.reject { |d| d["package"] == "WebRTC" }
root = "native/ios-app"
headers = ["$(SRCROOT)/native/launcher/include", "$(SRCROOT)/#{root}/Poki/Native"]
# @testable import VVoice also loads PhoneEngine's bridging header.
t.fetch("VVoiceTests").fetch("settings").fetch("base")["HEADER_SEARCH_PATHS"] = headers
t.fetch("VVoiceTests").fetch("settings").fetch("base")["SWIFT_ACTIVE_COMPILATION_CONDITIONS"] = "$(inherited) PRIVATE_PHONE"
t["PhoneEngine"] = {
  "type"=>"library.static", "platform"=>"iOS", "dependencies"=>deps,
  "sources"=>[{"path"=>root+"/Poki", "includes"=>["**/*.swift","**/*.m","**/*.h"],
    "excludes"=>["App/PokiApp.swift","Entry/SendTaskIntent.swift","Entry/TalkHereIntent.swift","Entry/ReconnectIntent.swift"]},
    {"path"=>root+"/Shared", "includes"=>["**/*.swift"]},
    "native/ios-gym/check/GymScorecard.swift","PersonalPhone/Engine.swift","PersonalPhone/Standby.swift","PersonalPhone/Simulator.c"],
  "settings"=>{"base"=>{
    "SWIFT_VERSION"=>"5.0", "SKIP_INSTALL"=>"YES", "DEFINES_MODULE"=>"YES",
    "SWIFT_ACTIVE_COMPILATION_CONDITIONS"=>"$(inherited) POKI_APP",
    "HEADER_SEARCH_PATHS"=>headers + %w[
      $(BUILD_DIR)/../../SourcePackages/checkouts/swift-numerics/Sources/_NumericsShims/include
      $(BUILD_DIR)/../../SourcePackages/checkouts/mlx-swift/Source/cLogSupport/include
      $(BUILD_DIR)/../../SourcePackages/checkouts/mlx-swift/Source/Cmlx/include
      $(BUILD_DIR)/../../SourcePackages/checkouts/yyjson/src
    ], "SWIFT_OBJC_BRIDGING_HEADER"=>root+"/Poki/Runtime/Poki-Bridging-Header.h",
    "EXTRACT_APP_INTENTS_METADATA"=>"NO",
    "OTHER_SWIFT_FLAGS"=>["$(inherited)"] + maps.flat_map { |m| ["-Xcc", "-fmodule-map-file="+m] }
  }}
}
app["sources"] += ["PersonalPhone/Panel.swift","EngineResources","src/data/voice-behavior-spec.json","Notices"]
base = app["settings"]["base"]
prepared = File.exist?(root + "/Poki/App/PhoneCapabilities.swift")
review = ENV["PHONE_HARDWARE_REVIEW"] == "1"
abort "Use a device build only for the local Calculator check" if review && ENV["VOICE_DEVICE_BUILD"] != "external"
profile = nil
if ENV["PHONE_OWNER_PROFILE"]
  path = ENV.fetch("PHONE_OWNER_PROFILE")
  abort "Use a private, untracked owner profile" unless File.file?(path) && (File.stat(path).mode & 0077).zero?
  profile = JSON.parse(File.read(path))
  abort "Expected only the public relay host and verification key" unless
    profile.keys.sort == %w[host verification] && profile["host"].match?(/\A[a-z0-9-]+(?:\.[a-z0-9-]+)+\z/) &&
    profile["verification"].match?(/\A[A-Za-z0-9_-]{43}\z/)
  abort "Never provision a review, simulator or tunnel build" if review || ENV["VOICE_DEVICE_BUILD"] != "external"
end
conditions = prepared ? " VOICE_COMPUTER_PREPARED" : ""
if ENV["PHONE_STANDBY_TAP_TEST"] == "1"
  abort "Trip probe requires unbound preview simulator" unless prepared && ENV["VOICE_DEVICE_BUILD"] == "simulator" && !profile && !review
  conditions += " PHONE_TRIP_TEST"
  t["PhoneEngine"]["sources"] << "PersonalPhone/Tests/TripRead.swift"
end
if review
  conditions += " VOICE_PHONE_REVIEW"
  t["PhoneEngine"]["sources"] << "PersonalPhone/HardwareReview.swift"
end
t["PhoneEngine"]["settings"]["base"]["SWIFT_ACTIVE_COMPILATION_CONDITIONS"] += conditions
# 64 (review) / 65 (owner) are preserved at commit 145ce42d.
v["settings"]["base"]["CURRENT_PROJECT_VERSION"] = review ? 70 : 74
base.merge!({
  "ENABLE_DEBUG_DYLIB"=>"NO",
  "SWIFT_ACTIVE_COMPILATION_CONDITIONS"=>"$(inherited) PRIVATE_PHONE" + conditions,
  "HEADER_SEARCH_PATHS"=>headers,
  "LD_RUNPATH_SEARCH_PATHS"=>engine["settings"]["base"]["LD_RUNPATH_SEARCH_PATHS"],
  "LIBRARY_SEARCH_PATHS"=>["$(inherited)", "$(SRCROOT)/libraries/$(PLATFORM_NAME)"],
  "OTHER_LDFLAGS"=>%w[$(inherited) -lpoki_launcher -lc++ -framework Security -framework SystemConfiguration],
  "OTHER_LDFLAGS[sdk=iphoneos*]"=>%w[$(inherited) -lpoki_launcher -lpoki_codex_voice -lc++ -framework Security -framework SystemConfiguration]
})
%w[Info DebugInfo].each do |name|
  file = "VVoice/"+name+".plist"
  info = JSON.parse(IO.popen(["plutil","-convert","json","-o","-",file], &:read))
  imported.each do |k|
    info[k] = engine["info"]["properties"].fetch(k)
  end
  info["NSBonjourServices"] = info["NSBonjourServices"].grep(/remote/)
  info["NSLocalNetworkUsageDescription"] = "仅在配置此 iPhone 的控制功能时连接本机开发者服务。"
  info["PersonalPhoneRevision"] = File.read(".one-scratch").strip
  info["PokiPersonalVKey"] = profile ? profile["verification"] : ""
  info["PersonalRelayHost"] = profile ? profile["host"] : ""
  info["CFBundleDisplayName"] = profile ? "V Voice" : "V Voice · 个人测试"
  info["VoiceHardwareReview"] = review
  IO.popen(["plutil","-convert","xml1","-o",file,"-"],"w") { |io| io.write(JSON.generate(info)) }
end
if ENV["BUILTIN_TUNNEL"] == "1"
  v["packages"]["PokiLoopback"] = {"path"=>"native/ios/PokiLoopback"}
  ext = YAML.load_file(root+"/project.yml")["targets"].fetch("PokiTunnel")
  ext["sources"].map! { |f| root+"/"+f }
  ext["info"]["path"] = root+"/PokiTunnel/Info.plist"
  ext["info"]["properties"]["CFBundleDisplayName"] = "V Voice 本机连接"
  ext["entitlements"]["path"] = root+"/PokiTunnel/Usage.entitlements"
  ext["settings"]["base"].merge!({"PRODUCT_BUNDLE_IDENTIFIER"=>"com.versa.vvoice.tunnel",
                                    "SWIFT_VERSION"=>"5.0", "SKIP_INSTALL"=>"YES"})
  t["PokiTunnel"] = ext
  app["dependencies"] << {"target"=>"PokiTunnel","embed"=>true}
  file = "VVoice/Usage.entitlements"
  ent = JSON.parse(IO.popen(["plutil","-convert","json","-o","-",file], &:read))
  app["entitlements"] = {"path"=>"VVoice/Personal.entitlements",
                          "properties"=>ent.merge(ext["entitlements"]["properties"])}
  base["CODE_SIGN_ENTITLEMENTS"] = app["entitlements"]["path"]
end
File.write("One.json",JSON.pretty_generate(v))
