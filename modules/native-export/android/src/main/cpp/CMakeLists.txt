cmake_minimum_required(VERSION 3.22.1)
project(native_export_files LANGUAGES C)
add_library(native_export_files SHARED export_files.c)
