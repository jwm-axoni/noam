const COMMANDS: &[&str] = &["pick_folder", "moved_folders", "forget_folder", "download_folder"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).ios_path("ios").build();
}
