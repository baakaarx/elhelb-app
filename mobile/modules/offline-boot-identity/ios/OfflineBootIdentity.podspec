require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'OfflineBootIdentity'
  s.version        = package['version']
  s.summary        = 'Provides a stable boot identity and monotonic uptime.'
  s.description    = s.summary
  s.license        = 'MIT'
  s.author         = 'Elhelb'
  s.homepage       = 'https://github.com/baakaarx/elhelp-app'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/baakaarx/elhelp-app.git' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.{h,m,swift}'
  s.pod_target_xcconfig = { 'DEFINES_MODULE' => 'YES' }
end
