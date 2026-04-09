import React from "react";
import Sidebar from "./components/Sidebar.jsx";
import ChatWindow from "./components/ChatWindow.jsx";
import ChatInputBar from "./components/ChatInputBar.jsx";
import { AppProvider } from "./context/AppContext.jsx";

export default function App() {
  return (
    <AppProvider>
      <div className="min-h-screen flex">
        <Sidebar />
        <div className="flex-1 px-4 sm:px-6 lg:px-8 py-6 flex flex-col">
          <ChatWindow />
          <div className="mt-4">
            <ChatInputBar />
          </div>
        </div>
      </div>
    </AppProvider>
  );
}

