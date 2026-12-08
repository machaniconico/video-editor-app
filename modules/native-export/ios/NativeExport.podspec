Pod::Spec.new do |s|
  s.name = 'NativeExport'
  s.version = '1.0.0'
  s.summary = 'Local AVFoundation video export for Expo'
  s.author = 'VideoEdit Pro'
  s.homepage = 'https://expo.dev'
  s.license = { :type => 'UNLICENSED' }
  s.source = { :path => '.' }
  s.platform = :ios, '15.1'
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'AVFoundation', 'CoreImage', 'CoreText', 'VideoToolbox'
  s.source_files = 'Sources/*.swift', 'Helpers/*.swift'
end
